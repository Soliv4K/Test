/* ---------- QUEST POOLS ---------- */
const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, PermissionFlagsBits, ButtonBuilder, ButtonStyle, ActionRowBuilder, EmbedBuilder, ActivityType } = require('discord.js');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const http = require('http');
require('dotenv').config();

const client = new Client({ 
  intents: [
    GatewayIntentBits.Guilds, 
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ] 
});

// Initialize SQLite database
const dbPath = path.join(__dirname, 'quest_bot.db');
const db = new sqlite3.Database(dbPath);

// Initialize database tables
db.serialize(() => {
  // Players table
  db.run(`CREATE TABLE IF NOT EXISTS players (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    discord_id TEXT UNIQUE,
    username TEXT,
    level INTEGER DEFAULT 1,
    xp INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Player inventory table
  db.run(`CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_id INTEGER,
    item_name TEXT,
    quantity INTEGER DEFAULT 1,
    FOREIGN KEY (player_id) REFERENCES players (id)
  )`);

  // Active quests table
  db.run(`CREATE TABLE IF NOT EXISTS active_quests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT UNIQUE,
    player_id INTEGER,
    quest_host_id TEXT,
    quest_data TEXT,
    status TEXT DEFAULT 'active',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (player_id) REFERENCES players (id)
  )`);
});

/* ---------- KEEP-ALIVE SERVER ---------- */
// Create a simple HTTP server to keep the bot alive on hosting platforms
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Discord Quest Bot is running!');
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🌐 Keep-alive server running on port ${PORT}`);
});

// Keep the process alive and handle crashes
process.on('unhandledRejection', (reason, promise) => {
  const errorMsg = `Unhandled Rejection at: ${promise}, reason: ${reason}`;
  console.error(errorMsg);
  logToChannel(errorMsg, 'ERROR');
});

process.on('uncaughtException', (error) => {
  const errorMsg = `Uncaught Exception: ${error.message}\nStack: ${error.stack}`;
  console.error(errorMsg);
  logToChannel(errorMsg, 'ERROR');
  
  // Don't exit immediately, give the bot a chance to recover
  setTimeout(() => {
    const recoveryMsg = 'Attempting to restart bot after uncaught exception...';
    console.log(recoveryMsg);
    logToChannel(recoveryMsg, 'WARN');
    client.login(process.env.TOKEN).catch(console.error);
  }, 5000);
});

/* ---------- QUEST CLEANUP SYSTEM ---------- */
async function cleanupInactiveQuests() {
  try {
    // Clean up unclaimed quests (2 hours)
    if (global.questData) {
      for (const [threadId, questData] of Object.entries(global.questData)) {
        const thread = client.channels.cache.get(threadId);
        if (!thread) {
          delete global.questData[threadId];
          continue;
        }
        
        const threadAge = Date.now() - thread.createdTimestamp;
        
        // Check if quest is claimed
        const isClaimedQuery = await new Promise((resolve) => {
          db.get("SELECT id FROM active_quests WHERE thread_id = ? AND status = 'active'", [threadId], (err, row) => {
            resolve(!!row);
          });
        });
        
        if (!isClaimedQuery && threadAge > UNCLAIMED_QUEST_TIMEOUT) {
          // Delete unclaimed quest thread
          try {
            await thread.delete();
            delete global.questData[threadId];
            logToChannel(`Deleted unclaimed quest thread: ${thread.name}`, 'INFO');
          } catch (err) {
            console.error('Error deleting unclaimed thread:', err);
          }
        }
      }
    }
    
    // Clean up claimed but inactive quests (7 days with warnings)
    const claimedQuests = await new Promise((resolve) => {
      db.all(`
        SELECT aq.*, p.username, p.discord_id 
        FROM active_quests aq 
        JOIN players p ON aq.player_id = p.id 
        WHERE aq.status = 'active'
      `, [], (err, rows) => {
        if (err) resolve([]);
        else resolve(rows);
      });
    });
    
    for (const quest of claimedQuests) {
      const questAge = Date.now() - new Date(quest.created_at).getTime();
      const timeUntilDeletion = CLAIMED_QUEST_TIMEOUT - questAge;
      
      const thread = client.channels.cache.get(quest.thread_id);
      if (!thread) {
        // Thread was deleted manually, remove from database
        db.run("DELETE FROM active_quests WHERE id = ?", [quest.id]);
        continue;
      }
      
      if (timeUntilDeletion <= 0) {
        // Delete the quest
        try {
          await thread.delete();
          db.run("DELETE FROM active_quests WHERE id = ?", [quest.id]);
          if (global.questData && global.questData[quest.thread_id]) {
            delete global.questData[quest.thread_id];
          }
          logToChannel(`Deleted inactive claimed quest: ${thread.name} (claimed by ${quest.username})`, 'WARN');
        } catch (err) {
          console.error('Error deleting claimed thread:', err);
        }
      } else if (timeUntilDeletion <= WARNING_TIME) {
        // Send warning (only once per quest)
        const warningKey = `warned_${quest.id}`;
        if (!global.questWarnings) global.questWarnings = {};
        
        if (!global.questWarnings[warningKey]) {
          const hoursLeft = Math.floor(timeUntilDeletion / (60 * 60 * 1000));
          
          const warningEmbed = new EmbedBuilder()
            .setColor(0xff6600)
            .setTitle("⚠️ Quest Deletion Warning")
            .setDescription(`This quest will be automatically deleted in **${hoursLeft} hours** due to inactivity!`)
            .addFields([
              { name: "🎯 Quest Claimer", value: `<@${quest.discord_id}>` },
              { name: "🔄 How to Refresh", value: "Ask your Game Master to use `/refreshthisquest` to reset the timer" },
              { name: "⏰ Time Remaining", value: `${hoursLeft} hours` }
            ])
            .setTimestamp();
          
          try {
            await thread.send({ 
              embeds: [warningEmbed],
              content: `<@${quest.discord_id}> ⚠️ **QUEST EXPIRING SOON!**`
            });
            global.questWarnings[warningKey] = true;
            logToChannel(`Sent deletion warning for quest: ${thread.name} (${hoursLeft}h remaining)`, 'WARN');
          } catch (err) {
            console.error('Error sending warning:', err);
          }
        }
      }
    }
    
  } catch (error) {
    console.error('Error in quest cleanup:', error);
    logToChannel(`Quest cleanup error: ${error.message}`, 'ERROR');
  }
}

const quests = {
  Easy: [
    { thing: "Tofu bandits stealing breadcrumbs at Astrub market",
      requirement: "Race Needed: Enutrof or Farmer – None otherwise",
      reward: "+ Small XP, + Fresh Eggs",
      debuff: "❌ No OP characters (Gods/Dragons/Xelors/Eliatropes)",
      xp: 100,
      items: ["Fresh Eggs"] },

    { thing: "Lost Bow Meow mewing somewhere in Astrub alleys",
      requirement: "None",
      reward: "+ XP, + Bow Meow Pet Food",
      debuff: "❌ No OP characters (Gods/Dragons/Xelors/Eliatropes)",
      xp: 100,
      items: ["Bow Meow Pet Food"] },

    { thing: "Young Iop stuck on the dojo roof after a jump",
      requirement: "None",
      reward: "+ XP, + Iop Bravery Medal",
      debuff: "❌ No OP characters (Gods/Dragons/Xelors/Eliatropes)",
      xp: 100,
      items: ["Iop Bravery Medal"] },

    { thing: "Gobbowl fans brawling outside the Sandglass Arena",
      requirement: "Role Required: Brawler or Melee Specialist",
      reward: "+ XP, + Team Jersey Cosmetic",
      xp: 120,
      items: ["Team Jersey Cosmetic"] },

    { thing: "Alchemist needs 5 Astrub Plain Blossoms, urgently",
      requirement: "Magic User or Herbalist Class only",
      reward: "+ XP, + Minor HP Potion",
      xp: 110,
      items: ["Minor HP Potion"] },

    { thing: "Cra apprentice scattered arrows in Tainela woods",
      requirement: "Race Needed: Cra or Hunter",
      reward: "+ XP, + Cra Training Bow",
      xp: 130,
      items: ["Cra Training Bow"] },

    { thing: "Shushu whisper haunting the town well",
      requirement: "Enchanted Weapon Required",
      reward: "+ XP, + Shushu Shard (Common)",
      xp: 140,
      items: ["Shushu Shard (Common)"] },

    { thing: "Drillbeak chick stuck up a Kaliptus tree",
      requirement: "Race Needed: Sadida",
      reward: "+ XP, + Bird Feather Components",
      xp: 100,
      items: ["Bird Feather Components"] },

    { thing: "Piwi burglars snatching deliveries from the Post Quay",
      requirement: "Magic User only",
      reward: "+ XP, + Piwis' Colour Dye",
      xp: 110,
      items: ["Piwis' Colour Dye"] },

    { thing: "Overgrown Gobball herd blocking the wheat road",
      requirement: "Race Needed: Osamodas or Farmer",
      reward: "+ XP, + Gobball Wool",
      xp: 100,
      items: ["Gobball Wool"] }
  ],

  Medium: [
    { thing: "Sram Rogues raiding a nearby tavern",
      requirement: "Race Needed: Rogue or Sram",
      reward: "+ XP, + Sram Loot (Weapons, Money)",
      xp: 250,
      items: ["Sram Loot", "Kama Coins"] },

    { thing: "Sadida spirits poisoning the Singing Forest",
      requirement: "Magic User only",
      reward: "+ XP, + Rare Herbs",
      xp: 220,
      items: ["Rare Herbs"] },

    { thing: "Ecaflip gamblers cheating travelling merchants",
      requirement: "None",
      reward: "+ XP, + Kama Pouch",
      debuff: "❌ No OP characters (Gods/Dragons/Xelors/Eliatropes)",
      xp: 200,
      items: ["Kama Pouch"] },

    { thing: "Bwork clan blocking the Zinit mountain pass",
      requirement: "Race Needed: Iop or Huppermage",
      reward: "+ XP, + Bwork Tusks",
      xp: 280,
      items: ["Bwork Tusks"] },

    { thing: "Miliboowolf pack prowling Emelka fields",
      requirement: "Hunter Class or Magic User only",
      reward: "+ XP, + Wolf Pelts",
      xp: 240,
      items: ["Wolf Pelts"] },

    { thing: "Xelor cult distorting time at the Clock Tower",
      requirement: "Magic Weapon Required",
      reward: "+ XP, + Temporal Gear Fragment",
      xp: 300,
      items: ["Temporal Gear Fragment"] },

    { thing: "Brâkmar fugitives sparking riots in Bonta streets",
      requirement: "Group Required (3+)",
      reward: "+ XP, + Reputation with Bontarian Guard",
      xp: 320,
      items: ["Bontarian Guard Badge"] },

    { thing: "Rogue bomb threat rumbling in the Astrub sewers",
      requirement: "Race Needed: Rogue or Foggernaut",
      reward: "+ XP, + Bomb Recipe Scroll",
      xp: 260,
      items: ["Bomb Recipe Scroll"] },

    { thing: "Pandawa pirates boarding Ferrytown barges",
      requirement: "Race Needed: Pandawa",
      reward: "+ XP, + Bamboo Milk",
      xp: 230,
      items: ["Bamboo Milk"] },

    { thing: "Enutrof thieves tunnelling beneath the Goldmine",
      requirement: "Magic User or Enutrof Class",
      reward: "+ XP, + Enutrof Nuggets",
      xp: 270,
      items: ["Enutrof Nuggets"] }
  ],

  Hard: [
    { thing: "Shushu-possessed blacksmith forging cursed blades",
      requirement: "Enchanted Weapon Required",
      reward: "+ Large XP, + Cursed Ore",
      xp: 500,
      items: ["Cursed Ore"] },

    { thing: "Orrok Titan terrorising Cania Peaks",
      requirement: "Race Needed: Iop or Sacrier",
      reward: "+ Large XP, + Titan Core",
      xp: 600,
      items: ["Titan Core"] },

    { thing: "Undead legion rising from Bygone Cemetery",
      requirement: "Magic User only",
      reward: "+ Large XP, + Relic Bone Dust",
      xp: 550,
      items: ["Relic Bone Dust"] },

    { thing: "Ogrest shard causing endless storms over Kelba",
      requirement: "Magic User only",
      reward: "+ Large XP, + Ogrest Tear",
      xp: 650,
      items: ["Ogrest Tear"] },

    { thing: "Ancient Sadida ancestor stirring in Altar Grove",
      requirement: "Race Needed: Sadida",
      reward: "+ Large XP, + Verdant Crown",
      xp: 580,
      items: ["Verdant Crown"] },

    { thing: "Dragon Pig awakening beneath Sadida Kingdom",
      requirement: "Group Required",
      reward: "+ Large XP, + Dragon Pig Tusks",
      xp: 700,
      items: ["Dragon Pig Tusks"] },

    { thing: "Sram arch-thief planning a heist on the Royal Mint",
      requirement: "Stealth Ability or Illusion Spells Required",
      reward: "+ Large XP, + Minted Gold Bars",
      xp: 620,
      items: ["Minted Gold Bars"] },

    { thing: "Brâkmar General staging a siege on Bonta Gate",
      requirement: "Warrior Class only",
      reward: "+ Large XP, + Siege Blueprint",
      xp: 680,
      items: ["Siege Blueprint"] },

    { thing: "Noxine energy leak freezing time pockets",
      requirement: "Race Needed: Xelor or Huppermage",
      reward: "+ Large XP, + Chrono Crystal",
      xp: 750,
      items: ["Chrono Crystal"] },

    { thing: "Eniripsa plague demon loose in Thicket of Yurbut",
      requirement: "Healer Class Only",
      reward: "+ Large XP, + Demon Ichor",
      xp: 720,
      items: ["Demon Ichor"] }
  ],

  Unique: [
    { thing: "The Starforged Knight awakens in a Void Rift",
      requirement: "Race Needed: Foggernaut or Eliotrope",
      reward: "+ 1 Evolutionary Card",
      xp: 1000,
      items: ["Evolutionary Card"] },

    { thing: "The Twelve Gods host a divine tournament on Mount Zinit",
      requirement: "Race Needed: Any – Roleplay Skill Required",
      reward: "+ God's Favor Token",
      xp: 1200,
      items: ["God's Favor Token"] },

    { thing: "A primordial Dofus hatches in the middle of Ingloriom",
      requirement: "Magic User or Dragon-blooded Required",
      reward: "+ Primordial Dofus Fragment",
      xp: 1500,
      items: ["Primordial Dofus Fragment"] },

    { thing: "The World of Twelve glitches—Time, Reality, and Wakfu unravel",
      requirement: "Race Needed: Xelor, Eliotrope, or Dimensional Mage",
      reward: "+ Reality Patch & Chrono Title",
      xp: 2000,
      items: ["Reality Patch", "Chrono Title"] },

    { thing: "A legendary hero's tomb is unearthed in Srambad",
      requirement: "Stealth or Trap Disarm Skill Required",
      reward: "+ Relic Gear Piece (Random Class)",
      xp: 1300,
      items: ["Relic Gear Piece"] }
  ]
};

/* ---------- TWISTS ---------- */
const twists = [
  "+ Chance to find a Magical Object at the end (58%)",
  "+ Host is marked by a mysterious symbol (50%)",
  "+ Quest location shifts randomly during RP (47%)",
  "+ Random ally joins the fight unexpectedly (60%)",
  "+ Quest draws attention from a minor god (30%)",
  "+ An ancient voice whispers advice throughout quest (42%)"
];

/* ---------- DATABASE HELPERS ---------- */
function createOrUpdatePlayer(discordId, username) {
  return new Promise((resolve, reject) => {
    db.get("SELECT * FROM players WHERE discord_id = ?", [discordId], (err, row) => {
      if (err) {
        reject(err);
        return;
      }
      
      if (row) {
        // Update username if changed
        db.run("UPDATE players SET username = ? WHERE discord_id = ?", [username, discordId], (err) => {
          if (err) reject(err);
          else resolve(row);
        });
      } else {
        // Create new player
        db.run("INSERT INTO players (discord_id, username) VALUES (?, ?)", [discordId, username], function(err) {
          if (err) reject(err);
          else {
            db.get("SELECT * FROM players WHERE id = ?", [this.lastID], (err, newRow) => {
              if (err) reject(err);
              else resolve(newRow);
            });
          }
        });
      }
    });
  });
}

function addItemToInventory(playerId, itemName, quantity = 1) {
  return new Promise((resolve, reject) => {
    db.get("SELECT * FROM inventory WHERE player_id = ? AND item_name = ?", [playerId, itemName], (err, row) => {
      if (err) {
        reject(err);
        return;
      }
      
      if (row) {
        // Update quantity
        db.run("UPDATE inventory SET quantity = quantity + ? WHERE player_id = ? AND item_name = ?", 
               [quantity, playerId, itemName], (err) => {
          if (err) reject(err);
          else resolve();
        });
      } else {
        // Add new item
        db.run("INSERT INTO inventory (player_id, item_name, quantity) VALUES (?, ?, ?)", 
               [playerId, itemName, quantity], (err) => {
          if (err) reject(err);
          else resolve();
        });
      }
    });
  });
}

function updatePlayerXP(playerId, xpGain) {
  return new Promise((resolve, reject) => {
    db.get("SELECT * FROM players WHERE id = ?", [playerId], (err, player) => {
      if (err) {
        reject(err);
        return;
      }
      
      const newXP = player.xp + xpGain;
      const newLevel = Math.floor(newXP / 1000) + 1; // Level up every 1000 XP
      
      db.run("UPDATE players SET xp = ?, level = ? WHERE id = ?", [newXP, newLevel, playerId], (err) => {
        if (err) reject(err);
        else resolve({ oldLevel: player.level, newLevel, xpGain });
      });
    });
  });
}

/* ---------- HELPERS ---------- */
function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}
function chance(percent) {
  return Math.random() < percent / 100;
}

/* ---------- LOGGING SYSTEM ---------- */
let logChannelId = null;
let liveLogMessageId = null;
let liveLogChannelId = null;

// Quest cleanup intervals (in milliseconds)
const UNCLAIMED_QUEST_TIMEOUT = 2 * 60 * 60 * 1000; // 2 hours
const CLAIMED_QUEST_TIMEOUT = 7 * 24 * 60 * 60 * 1000; // 7 days
const WARNING_TIME = 24 * 60 * 60 * 1000; // 24 hours before deletion

// Custom logging function
function logToChannel(message, type = 'INFO') {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] ${type}: ${message}`;
  
  // Always log to console
  console.log(logMessage);
  
  // Send to Discord channel if set
  if (logChannelId && client.channels) {
    const channel = client.channels.cache.get(logChannelId);
    if (channel && channel.isTextBased()) {
      const embed = new EmbedBuilder()
        .setColor(type === 'ERROR' ? 0xff0000 : type === 'WARN' ? 0xffaa00 : 0x00ff00)
        .setTitle(`🤖 Bot ${type}`)
        .setDescription(`\`\`\`${message}\`\`\``)
        .setTimestamp();
      
      channel.send({ embeds: [embed] }).catch(err => {
        console.error('Failed to send log to Discord:', err);
      });
    }
  }
}

// Live log updating function
async function updateLiveLog() {
  if (!liveLogMessageId || !liveLogChannelId || !client.channels) return;
  
  const channel = client.channels.cache.get(liveLogChannelId);
  if (!channel || !channel.isTextBased()) return;
  
  try {
    // Check if message still exists, if not create a new one
    let message;
    try {
      message = await channel.messages.fetch(liveLogMessageId);
    } catch (error) {
      // Message was deleted, create a new one
      console.log('Live log message was deleted, creating new one...');
      message = null;
    }
    
    // Get bot stats
    const uptimeSeconds = Math.floor(client.uptime / 1000);
    const uptimeString = `${Math.floor(uptimeSeconds / 3600)}h ${Math.floor((uptimeSeconds % 3600) / 60)}m ${uptimeSeconds % 60}s`;
    
    // Get database stats and active quests
    const stats = await new Promise((resolve) => {
      db.all(`
        SELECT 
          (SELECT COUNT(*) FROM players) as players,
          (SELECT COUNT(*) FROM active_quests WHERE status = 'active') as active_quests,
          (SELECT COUNT(*) FROM active_quests WHERE status = 'completed') as completed_quests
      `, [], (err, result) => {
        if (err) resolve({ players: 'Error', active_quests: 'Error', completed_quests: 'Error' });
        else resolve(result[0]);
      });
    });
    
    // Get active quest details with timers
    const activeQuests = await new Promise((resolve) => {
      db.all(`
        SELECT aq.*, p.username 
        FROM active_quests aq 
        JOIN players p ON aq.player_id = p.id 
        WHERE aq.status = 'active' 
        ORDER BY aq.created_at DESC
      `, [], (err, rows) => {
        if (err) resolve([]);
        else resolve(rows);
      });
    });
    
    // Get unclaimed quests (threads without claims)
    const unclaimedQuests = [];
    if (global.questData) {
      for (const [threadId, questData] of Object.entries(global.questData)) {
        const claimed = activeQuests.some(q => q.thread_id === threadId);
        if (!claimed) {
          const thread = client.channels.cache.get(threadId);
          if (thread) {
            const timeLeft = UNCLAIMED_QUEST_TIMEOUT - (Date.now() - thread.createdTimestamp);
            if (timeLeft > 0) {
              unclaimedQuests.push({
                threadId,
                threadName: thread.name,
                timeLeft: Math.floor(timeLeft / (60 * 1000)) // minutes
              });
            }
          }
        }
      }
    }
    
    // Build active quests field
    let activeQuestsText = "";
    if (activeQuests.length === 0 && unclaimedQuests.length === 0) {
      activeQuestsText = "No active quests";
    } else {
      // Claimed quests
      for (const quest of activeQuests.slice(0, 5)) { // Limit to 5 to avoid character limits
        const questData = JSON.parse(quest.quest_data);
        const createdTime = new Date(quest.created_at).getTime();
        const timeLeft = CLAIMED_QUEST_TIMEOUT - (Date.now() - createdTime);
        const daysLeft = Math.floor(timeLeft / (24 * 60 * 60 * 1000));
        const hoursLeft = Math.floor((timeLeft % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
        
        activeQuestsText += `🎯 **${questData.mode}** - ${quest.username}\n`;
        activeQuestsText += `   ⏱️ ${daysLeft}d ${hoursLeft}h left\n`;
      }
      
      // Unclaimed quests
      for (const quest of unclaimedQuests.slice(0, 3)) {
        activeQuestsText += `⏳ **Unclaimed** - ${quest.threadName.substring(0, 30)}...\n`;
        activeQuestsText += `   ⏱️ ${quest.timeLeft}m left\n`;
      }
      
      if (activeQuests.length > 5) {
        activeQuestsText += `\n... and ${activeQuests.length - 5} more claimed quests`;
      }
    }
    
    const liveEmbed = new EmbedBuilder()
      .setColor(0x0099ff)
      .setTitle("📊 Live Bot Status")
      .setDescription("🟢 **Online & Operational** - Auto-updating every 2 minutes")
      .addFields([
        { name: "⏱️ Uptime", value: uptimeString, inline: true },
        { name: "📡 Ping", value: `${client.ws.ping}ms`, inline: true },
        { name: "💾 Memory", value: `${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB`, inline: true },
        { name: "👥 Players", value: stats.players.toString(), inline: true },
        { name: "🎯 Active Quests", value: stats.active_quests.toString(), inline: true },
        { name: "✅ Completed", value: stats.completed_quests.toString(), inline: true },
        { name: "📋 Quest Details", value: activeQuestsText.length > 0 ? activeQuestsText : "No active quests", inline: false }
      ])
      .setTimestamp()
      .setFooter({ text: `Quest Manager v2.1 • Next update: <t:${Math.floor((Date.now() + 120000) / 1000)}:R>` });
    
    if (message) {
      // Update existing message
      await message.edit({ embeds: [liveEmbed] });
    } else {
      // Create new message
      const newMessage = await channel.send({ embeds: [liveEmbed] });
      liveLogMessageId = newMessage.id;
      console.log('Created new live log message:', liveLogMessageId);
    }
    
  } catch (error) {
    console.error('Error updating live log:', error);
    // If there's an error, try to create a new message
    try {
      const channel = client.channels.cache.get(liveLogChannelId);
      if (channel) {
        const errorEmbed = new EmbedBuilder()
          .setColor(0xff0000)
          .setTitle("⚠️ Live Log Error")
          .setDescription("There was an error updating the live log. Creating a new one...")
          .setTimestamp();
        
        const newMessage = await channel.send({ embeds: [errorEmbed] });
        liveLogMessageId = newMessage.id;
        
        // Try to update with actual data in 10 seconds
        setTimeout(() => updateLiveLog(), 10000);
      }
    } catch (createError) {
      console.error('Error creating new live log message:', createError);
    }
  }
}

/* ---------- SLASH COMMANDS ---------- */
const commands = [
  new SlashCommandBuilder()
    .setName('randomizer')
    .setDescription('Spin the Wakfu quest wheel!')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
    
  new SlashCommandBuilder()
    .setName('giverewards')
    .setDescription('Give quest rewards to a player (Quest Host only)')
    .addUserOption(option =>
      option.setName('player')
        .setDescription('The player to give rewards to')
        .setRequired(true)),
        
  new SlashCommandBuilder()
    .setName('stats')
    .setDescription('View player stats and inventory')
    .addUserOption(option =>
      option.setName('user')
        .setDescription('User to check stats for (leave empty for yourself)')
        .setRequired(false)),
        
  new SlashCommandBuilder()
    .setName('refreshthisquest')
    .setDescription('Refresh quest timer (Game Master only)')
    .addStringOption(option =>
      option.setName('password')
        .setDescription('Authorization password')
        .setRequired(true)),
        
  new SlashCommandBuilder()
    .setName('setlogchannel')
    .setDescription('Set the bot logging channel (Owner only)')
    .addChannelOption(option =>
      option.setName('channel')
        .setDescription('Channel to send bot logs to')
        .setRequired(true))
    .addStringOption(option =>
      option.setName('password')
        .setDescription('Authorization password')
        .setRequired(true)),
        
  new SlashCommandBuilder()
    .setName('botlogs')
    .setDescription('Force update the live log message (Owner only)')
    .addStringOption(option =>
      option.setName('password')
        .setDescription('Authorization password')
        .setRequired(true))
].map(c => c.toJSON());

client.once('ready', async () => {
  const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);
  await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
  const readyMsg = `Logged in as ${client.user.tag} – Bot ready with database!`;
  console.log(`🤖 ${readyMsg}`);
  logToChannel(readyMsg, 'INFO');
  
  // Set bot status - FIXED: Use proper ActivityType
  client.user.setActivity('Managing Wakfu Quests', { type: ActivityType.Watching });
  
  // Initialize global variables
  global.questData = global.questData || {};
  global.questWarnings = global.questWarnings || {};
  
  // Keep-alive ping every 5 minutes
  setInterval(() => {
    const pingMsg = `Bot ping - ${new Date().toISOString()}`;
    console.log(`🔄 ${pingMsg}`);
  }, 5 * 60 * 1000);
  
  // Update live logs every 2 minutes
  setInterval(() => {
    updateLiveLog();
  }, 2 * 60 * 1000);
  
  // Clean up inactive quests every 30 minutes
  setInterval(() => {
    cleanupInactiveQuests();
  }, 30 * 60 * 1000);
  
  // Initial cleanup and live log update
  setTimeout(() => {
    cleanupInactiveQuests();
    updateLiveLog();
  }, 10000); // Wait 10 seconds for bot to fully initialize
});

// Auto-reconnect on disconnect
client.on('disconnect', () => {
  const disconnectMsg = 'Bot disconnected, attempting to reconnect...';
  console.log(`⚠️ ${disconnectMsg}`);
  logToChannel(disconnectMsg, 'WARN');
  setTimeout(() => {
    client.login(process.env.TOKEN).catch(console.error);
  }, 5000);
});

// Handle errors gracefully
client.on('error', (error) => {
  const errorMsg = `Discord client error: ${error.message}`;
  console.error(errorMsg);
  logToChannel(errorMsg, 'ERROR');
});

client.on('warn', (warning) => {
  const warnMsg = `Discord client warning: ${warning}`;
  console.warn(warnMsg);
  logToChannel(warnMsg, 'WARN');
});

/* ---------- INTERACTIONS ---------- */
client.on('interactionCreate', async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction);
    } else if (interaction.isButton()) {
      await handleButtonClick(interaction);
    }
  } catch (error) {
    console.error('Error handling interaction:', error);
    logToChannel(`Interaction error: ${error.message}`, 'ERROR');
    
    // Attempt to respond to the interaction if we haven't already
    try {
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: "❌ An error occurred while processing your request. Please try again.",
          ephemeral: true
        });
      } else if (interaction.deferred) {
        await interaction.editReply({
          content: "❌ An error occurred while processing your request. Please try again."
        });
      }
    } catch (replyError) {
      console.error('Error sending error reply:', replyError);
    }
  }
});

async function handleSlashCommand(interaction) {
  const { commandName } = interaction;
  const OWNER_PASSWORD = "DreamIsTheBest";
  
  try {
    // Defer reply for potentially long-running commands
    if (['randomizer', 'giverewards', 'stats'].includes(commandName)) {
      await interaction.deferReply();
    }
    
    if (commandName === 'setlogchannel') {
      const password = interaction.options.getString('password');
      const channel = interaction.options.getChannel('channel');
      
      if (password !== OWNER_PASSWORD) {
        return await interaction.reply({
          content: "❌ Invalid password! Access denied.",
          ephemeral: true
        });
      }
      
      if (!channel.isTextBased()) {
        return await interaction.reply({
          content: "❌ Please select a text channel for logging.",
          ephemeral: true
        });
      }
      
      logChannelId = channel.id;
      liveLogChannelId = channel.id;
      
      const successEmbed = new EmbedBuilder()
        .setColor(0x00ff00)
        .setTitle("🔧 Logging Channel Set")
        .setDescription(`Bot logs will now be sent to ${channel}`)
        .addFields([
          { name: "Channel", value: `${channel}`, inline: true },
          { name: "Channel ID", value: `${channel.id}`, inline: true }
        ])
        .setTimestamp();
      
      await interaction.reply({ embeds: [successEmbed], ephemeral: true });
      
      // Send test log and create live log message
      logToChannel(`Logging channel set to #${channel.name} by ${interaction.user.tag}`, 'INFO');
      
      // Create initial live log message
      const initialLiveEmbed = new EmbedBuilder()
        .setColor(0x0099ff)
        .setTitle("📊 Live Bot Status")
        .setDescription("🟢 **Initializing...** - Setting up live updates")
        .setTimestamp();
      
      try {
        const liveMessage = await channel.send({ embeds: [initialLiveEmbed] });
        liveLogMessageId = liveMessage.id;
        
        // Update immediately
        setTimeout(() => updateLiveLog(), 2000);
      } catch (err) {
        console.error('Error creating live log message:', err);
      }
      
    } else if (commandName === 'botlogs') {
      const password = interaction.options.getString('password');
      
      if (password !== OWNER_PASSWORD) {
        return await interaction.reply({
          content: "❌ Invalid password! Access denied.",
          ephemeral: true
        });
      }
      
      if (!logChannelId) {
        return await interaction.reply({
          content: "❌ No logging channel set! Use `/setlogchannel` first.",
          ephemeral: true
        });
      }
      
      // Force an immediate update of the live log
      await updateLiveLog();
      
      await interaction.reply({
        content: `✅ Live log updated! Check <#${logChannelId}> for the latest status.`,
        ephemeral: true
      });
      
      logToChannel(`Manual log update requested by ${interaction.user.tag}`, 'INFO');
      
    } else if (commandName === 'refreshthisquest') {
      const password = interaction.options.getString('password');
      
      if (password !== OWNER_PASSWORD) {
        return await interaction.reply({
          content: "❌ Invalid password! Only Game Masters can refresh quests.",
          ephemeral: true
        });
      }
      
      if (!interaction.channel.isThread()) {
        return await interaction.reply({
          content: "❌ This command can only be used in quest threads!",
          ephemeral: true
        });
      }
      
      // Check if this is an active quest thread
      const threadId = interaction.channel.id;
      const activeQuest = await new Promise((resolve) => {
        db.get(`
          SELECT aq.*, p.username, p.discord_id 
          FROM active_quests aq 
          JOIN players p ON aq.player_id = p.id 
          WHERE aq.thread_id = ? AND aq.status = 'active'
        `, [threadId], (err, row) => {
          if (err) resolve(null);
          else resolve(row);
        });
      });
      
      if (!activeQuest) {
        return await interaction.reply({
          content: "❌ This thread doesn't have an active quest to refresh!",
          ephemeral: true
        });
      }
      
      // Reset the quest creation time to current time (extends by 7 days)
      db.run("UPDATE active_quests SET created_at = CURRENT_TIMESTAMP WHERE id = ?", [activeQuest.id], (err) => {
        if (err) {
          return interaction.reply({
            content: "❌ Error refreshing quest timer.",
            ephemeral: true
          });
        }
      });
      
      // Clear warning flag
      const warningKey = `warned_${activeQuest.id}`;
      if (global.questWarnings && global.questWarnings[warningKey]) {
        delete global.questWarnings[warningKey];
      }
      
      const refreshEmbed = new EmbedBuilder()
        .setColor(0x00ff00)
        .setTitle("🔄 Quest Timer Refreshed!")
        .setDescription(`Quest timer has been reset to 7 days from now`)
        .addFields([
          { name: "🎯 Quest Claimer", value: `<@${activeQuest.discord_id}>` },
          { name: "👤 Refreshed By", value: `${interaction.user.tag}` },
          { name: "⏰ New Expiry", value: `<t:${Math.floor((Date.now() + CLAIMED_QUEST_TIMEOUT) / 1000)}:R>` }
        ])
        .setTimestamp();
      
      await interaction.reply({ embeds: [refreshEmbed] });
      
      logToChannel(`Quest timer refreshed by ${interaction.user.tag} for ${activeQuest.username}'s quest`, 'INFO');
      
    } else if (commandName === 'randomizer') {
      if (!interaction.member.permissions.has('Administrator')) {
        return await interaction.editReply({
          content: "🚫 You need Administrator permission to use this command."
        });
      }

      const roll = Math.random();
      let mode = "Easy";
      if (roll < 0.05) mode = "Unique";
      else if (roll < 0.25) mode = "Hard";
      else if (roll < 0.6) mode = "Medium";

      const quest = pick(quests[mode]);
      const twist = (mode === "Hard" || mode === "Unique") && chance(20) ? pick(twists) : null;
      const host = interaction.user.username;

      const fields = [
        { name: "🛡️ Mode", value: mode, inline: true },
        { name: "⚔️ Encounter", value: quest.thing },
        { name: "📍 Requirement", value: quest.requirement },
        { name: "🎁 Reward", value: quest.reward },
        { name: "👤 Quest Host", value: host }
      ];

      if (quest.debuff) fields.push({ name: "🚫 Restriction", value: quest.debuff });
      if (twist) fields.push({ name: "🎲 Twist", value: twist });

      const embed = new EmbedBuilder()
        .setColor(mode === "Easy" ? 0x00ccff : mode === "Medium" ? 0xffaa00 : mode === "Hard" ? 0xff4444 : 0x9932CC)
        .setTitle("🎰 Wakfu Quest Roulette")
        .addFields(fields)
        .setTimestamp();

      await interaction.editReply({ embeds: [embed] });

      // Log quest creation
      logToChannel(`Quest created: ${mode} - "${quest.thing}" by ${interaction.user.tag}`, 'INFO');

      // Create thread for quest claiming
      const message = await interaction.fetchReply();
      const thread = await message.startThread({
        name: `Quest: ${quest.thing.substring(0, 50)}...`,
        autoArchiveDuration: 1440, // 24 hours
        reason: 'Quest claiming thread'
      });

      // Create claim button
      const claimButton = new ButtonBuilder()
        .setCustomId('claim_quest')
        .setLabel('🎯 Claim Quest')
        .setStyle(ButtonStyle.Primary);

      const row = new ActionRowBuilder().addComponents(claimButton);

      const claimEmbed = new EmbedBuilder()
        .setColor(0x00ff00)
        .setTitle("🎯 Quest Available!")
        .setDescription("Would you like to claim this quest? Click the button below!")
        .addFields([
          { name: "Quest Host", value: `<@${interaction.user.id}>`, inline: true },
          { name: "Mode", value: mode, inline: true }
        ]);

      await thread.send({ 
        embeds: [claimEmbed], 
        components: [row],
        content: `Quest hosted by <@${interaction.user.id}>`
      });

      // Store quest data for later use
      global.questData = global.questData || {};
      global.questData[thread.id] = {
        quest: quest,
        mode: mode,
        hostId: interaction.user.id,
        twist: twist
      };

    } else if (commandName === 'giverewards') {
      const targetUser = interaction.options.getUser('player');
      
      // Check if there's an active quest in this thread
      if (!interaction.channel.isThread()) {
        return await interaction.editReply({
          content: "❌ This command can only be used in quest threads!"
        });
      }

      // Check if user is the quest host
      const questData = global.questData?.[interaction.channel.id];
      if (!questData || questData.hostId !== interaction.user.id) {
        return await interaction.editReply({
          content: "❌ Only the quest host can give rewards!"
        });
      }

      // Check if the target user claimed this quest
      db.get("SELECT * FROM active_quests WHERE thread_id = ? AND player_id = (SELECT id FROM players WHERE discord_id = ?)", 
             [interaction.channel.id, targetUser.id], async (err, questRecord) => {
        if (err || !questRecord) {
          return await interaction.editReply({
            content: "❌ This user hasn't claimed this quest!"
          });
        }

        try {
          // Give XP and level up
          const levelResult = await updatePlayerXP(questRecord.player_id, questData.quest.xp);
          
          // Add items to inventory
          for (const item of questData.quest.items) {
            await addItemToInventory(questRecord.player_id, item);
          }

          // Mark quest as completed
          db.run("UPDATE active_quests SET status = 'completed' WHERE id = ?", [questRecord.id]);

          const rewardEmbed = new EmbedBuilder()
            .setColor(0x00ff00)
            .setTitle("🎁 Quest Rewards Given!")
            .setDescription(`<@${targetUser.id}> has received their quest rewards!`)
            .addFields([
              { name: "XP Gained", value: `+${questData.quest.xp} XP`, inline: true },
              { name: "Level", value: `${levelResult.oldLevel} → ${levelResult.newLevel}`, inline: true },
              { name: "Items Received", value: questData.quest.items.join(", ") || "None" }
            ]);

          if (levelResult.newLevel > levelResult.oldLevel) {
            rewardEmbed.setDescription(
              `🎉 <@${targetUser.id}> has leveled up and received their quest rewards!`
            );
          }

          await interaction.editReply({ embeds: [rewardEmbed] });

          // Log reward giving
          logToChannel(`Rewards given: ${questData.quest.xp} XP + items to ${targetUser.tag} by ${interaction.user.tag}`, 'INFO');

        } catch (error) {
          console.error('Error giving rewards:', error);
          await interaction.editReply({
            content: "❌ An error occurred while giving rewards."
          });
        }
      });

    } else if (commandName === 'stats') {
      const targetUser = interaction.options.getUser('user') || interaction.user;
      
      try {
        const player = await new Promise((resolve, reject) => {
          db.get("SELECT * FROM players WHERE discord_id = ?", [targetUser.id], (err, row) => {
            if (err) reject(err);
            else resolve(row);
          });
        });

        if (!player) {
          return await interaction.editReply({
            content: `❌ ${targetUser.id === interaction.user.id ? 'You haven\'t' : 'This user hasn\'t'} participated in any quests yet!`
          });
        }

        const inventory = await new Promise((resolve, reject) => {
          db.all("SELECT * FROM inventory WHERE player_id = ? ORDER BY item_name", [player.id], (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
          });
        });

        const xpToNextLevel = 1000 - (player.xp % 1000);
        
        const statsEmbed = new EmbedBuilder()
          .setColor(0x0099ff)
          .setTitle(`📊 ${player.username}'s Stats`)
          .setThumbnail(targetUser.displayAvatarURL())
          .addFields([
            { name: "🏆 Level", value: `${player.level}`, inline: true },
            { name: "⭐ Total XP", value: `${player.xp}`, inline: true },
            { name: "📈 XP to Next Level", value: `${xpToNextLevel}`, inline: true }
          ])
          .setTimestamp();

        if (inventory.length > 0) {
          const inventoryText = inventory
            .map(item => `${item.item_name} (${item.quantity})`)
            .join("\n");
          
          if (inventoryText.length <= 1024) {
            statsEmbed.addFields([{ name: "🎒 Inventory", value: inventoryText }]);
          } else {
            statsEmbed.addFields([{ name: "🎒 Inventory", value: `${inventory.length} items (too many to display)` }]);
          }
        } else {
          statsEmbed.addFields([{ name: "🎒 Inventory", value: "Empty" }]);
        }

        await interaction.editReply({ embeds: [statsEmbed] });

      } catch (error) {
        console.error('Error fetching stats:', error);
        await interaction.editReply({
          content: "❌ An error occurred while fetching stats."
        });
      }
    }
    
  } catch (error) {
    console.error('Error in handleSlashCommand:', error);
    logToChannel(`Slash command error (${commandName}): ${error.message}`, 'ERROR');
    
    try {
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: "❌ An error occurred while processing your command. Please try again.",
          ephemeral: true
        });
      } else if (interaction.deferred) {
        await interaction.editReply({
          content: "❌ An error occurred while processing your command. Please try again."
        });
      }
    } catch (replyError) {
      console.error('Error sending command error reply:', replyError);
    }
  }
}

async function handleButtonClick(interaction) {
  try {
    await interaction.deferReply({ ephemeral: true });
    
    if (interaction.customId === 'claim_quest') {
      const threadId = interaction.channel.id;
      const questData = global.questData?.[threadId];
      
      if (!questData) {
        return await interaction.editReply({
          content: "❌ Quest data not found!"
        });
      }

      try {
        // Create or update player
        const player = await createOrUpdatePlayer(interaction.user.id, interaction.user.username);
        
        // Check if quest is already claimed
        db.get("SELECT * FROM active_quests WHERE thread_id = ?", [threadId], async (err, existingQuest) => {
          if (err) {
            return await interaction.editReply({
              content: "❌ Database error occurred."
            });
          }

          if (existingQuest) {
            return await interaction.editReply({
              content: "❌ This quest has already been claimed!"
            });
          }

          // Claim the quest
          db.run("INSERT INTO active_quests (thread_id, player_id, quest_host_id, quest_data) VALUES (?, ?, ?, ?)",
                 [threadId, player.id, questData.hostId, JSON.stringify(questData)], async (err) => {
            if (err) {
              console.error('Error claiming quest:', err);
              return await interaction.editReply({
                content: "❌ Error claiming quest."
              });
            }

            const claimEmbed = new EmbedBuilder()
              .setColor(0x00ff00)
              .setTitle("✅ Quest Claimed!")
              .setDescription(`<@${interaction.user.id}> has claimed this quest!`)
              .addFields([
                { name: "Quest Host", value: `<@${questData.hostId}>` },
                { name: "Expected Rewards", value: questData.quest.reward }
              ])
              .setFooter({ text: "Good luck on your adventure! The host can use /giverewards when completed." });

            // Send public confirmation
            await interaction.channel.send({ embeds: [claimEmbed] });
            
            // Send private confirmation
            await interaction.editReply({ 
              content: "✅ Quest claimed successfully! Good luck on your adventure!"
            });

            // Log quest claiming
            logToChannel(`Quest claimed by ${interaction.user.tag} in thread ${threadId}`, 'INFO');

            // Disable the claim button
            const disabledButton = new ButtonBuilder()
              .setCustomId('claim_quest_disabled')
              .setLabel('Quest Claimed')
              .setStyle(ButtonStyle.Secondary)
              .setDisabled(true);

            const disabledRow = new ActionRowBuilder().addComponents(disabledButton);
            
            try {
              await interaction.message.edit({ components: [disabledRow] });
            } catch (editError) {
              console.error('Error disabling button:', editError);
            }
          });
        });

      } catch (error) {
        console.error('Error in quest claiming:', error);
        await interaction.editReply({
          content: "❌ An error occurred while claiming the quest."
        });
      }
    }
    
  } catch (error) {
    console.error('Error in handleButtonClick:', error);
    logToChannel(`Button interaction error: ${error.message}`, 'ERROR');
    
    try {
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: "❌ An error occurred while processing your interaction. Please try again.",
          ephemeral: true
        });
      } else if (interaction.deferred) {
        await interaction.editReply({
          content: "❌ An error occurred while processing your interaction. Please try again."
        });
      }
    } catch (replyError) {
      console.error('Error sending button error reply:', replyError);
    }
  }
}

// Gracefully close database connection on exit
process.on('SIGINT', () => {
  console.log('Closing database connection...');
  server.close();
  db.close((err) => {
    if (err) {
      console.error('Error closing database:', err);
    } else {
      console.log('Database connection closed.');
    }
    process.exit(0);
  });
});

process.on('SIGTERM', () => {
  console.log('Received SIGTERM, gracefully shutting down...');
  server.close();
  db.close((err) => {
    if (err) {
      console.error('Error closing database:', err);
    } else {
      console.log('Database connection closed.');
    }
    process.exit(0);
  });
});

/* ---------- START BOT ---------- */
console.log('🚀 Starting Discord Quest Bot...');

// Login with retry logic
function loginWithRetry(retries = 5) {
  client.login(process.env.TOKEN)
    .then(() => {
      console.log('✅ Bot login successful');
    })
    .catch((error) => {
      console.error('❌ Bot login failed:', error);
      if (retries > 0) {
        console.log(`🔄 Retrying login in 10 seconds... (${retries} attempts left)`);
        setTimeout(() => loginWithRetry(retries - 1), 10000);
      } else {
        console.error('💀 All login attempts failed. Exiting...');
        process.exit(1);
      }
    });
}

loginWithRetry();loginWithRetry();

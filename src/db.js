const mysql = require("mysql2/promise");
const { hashPassword } = require("./auth");

let pool = null;

function config() {
  const address = (process.env.MYSQL_ADDRESS || "").trim();
  let host = address;
  let port = 3306;
  if (address.indexOf(":") >= 0) {
    const parts = address.split(":");
    host = parts[0];
    port = Number(parts[1] || 3306);
  }
  const db = (process.env.MYSQL_DATABASE || "roster").replace(/[^A-Za-z0-9_]/g, "");
  return {
    host,
    port,
    user: process.env.MYSQL_USERNAME || "root",
    password: process.env.MYSQL_PASSWORD || "",
    database: db || "roster"
  };
}

async function initDb() {
  const c = config();
  if (!c.host) throw new Error("missing MYSQL_ADDRESS");

  const bootstrap = await mysql.createConnection({
    host: c.host,
    port: c.port,
    user: c.user,
    password: c.password
  });
  await bootstrap.query("CREATE DATABASE IF NOT EXISTS `" + c.database + "` DEFAULT CHARACTER SET utf8mb4");
  await bootstrap.end();

  pool = mysql.createPool({
    host: c.host,
    port: c.port,
    user: c.user,
    password: c.password,
    database: c.database,
    waitForConnections: true,
    connectionLimit: 5,
    charset: "utf8mb4"
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(64) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      name VARCHAR(64) NOT NULL,
      role VARCHAR(16) NOT NULL DEFAULT 'admin',
      active TINYINT NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS roster_weeks (
      week INT NOT NULL PRIMARY KEY,
      data LONGTEXT NOT NULL,
      updated_by VARCHAR(64) NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      actor VARCHAR(64) NOT NULL,
      action VARCHAR(64) NOT NULL,
      target VARCHAR(128) DEFAULT '',
      before_text TEXT,
      after_text TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wx_users (
      openid VARCHAR(128) NOT NULL PRIMARY KEY,
      member_name VARCHAR(64) NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS subscriptions (
      openid VARCHAR(128) NOT NULL,
      template_id VARCHAR(128) NOT NULL,
      remaining INT NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (openid, template_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS timetable_cache (
      id INT NOT NULL PRIMARY KEY,
      data LONGTEXT NOT NULL,
      updated_by VARCHAR(64) DEFAULT '',
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS reminder_logs (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      openid VARCHAR(128) NOT NULL,
      member_name VARCHAR(64) NOT NULL,
      shift_key VARCHAR(128) NOT NULL,
      status VARCHAR(32) NOT NULL,
      message VARCHAR(255) DEFAULT '',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_shift (openid, shift_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  const username = (process.env.ADMIN_USERNAME || "mcdazhu").trim();
  const password = process.env.ADMIN_PASSWORD || "";
  const name = (process.env.ADMIN_NAME || username).trim();
  if (password) {
    const [rows] = await pool.query("SELECT id FROM accounts WHERE username=? LIMIT 1", [username]);
    if (!rows.length) {
      await pool.query(
        "INSERT INTO accounts (username, password_hash, name, role) VALUES (?, ?, ?, 'admin')",
        [username, hashPassword(password), name]
      );
      console.log("seeded admin account: " + username);
    }
  } else {
    console.warn("ADMIN_PASSWORD not set; admin account not seeded");
  }

  return pool;
}

function getPool() {
  if (!pool) throw new Error("database not initialized");
  return pool;
}

async function addAudit(entry) {
  const p = getPool();
  await p.query(
    "INSERT INTO audit_logs (actor, action, target, before_text, after_text) VALUES (?, ?, ?, ?, ?)",
    [entry.actor || "未知", entry.action || "操作", entry.target || "", entry.before || "", entry.after || ""]
  );
}

module.exports = { initDb, getPool, addAudit };

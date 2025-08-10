// @ts-nocheck  
import initSqlJs, { Database, SqlJsStatic } from 'sql.js/dist/sql-wasm';
import { get, set } from 'idb-keyval';

const DB_KEY = 'concordance_sqlite_db_v1';
const locateFile = (file: string) => `/${file}`;

let SQL: SqlJsStatic | null = null;
let dbInstance: Database | null = null;

export async function getDb(): Promise<Database> {
  if (dbInstance) return dbInstance;

  if (!SQL) {
    SQL = await initSqlJs({ locateFile });
  }

  const saved = await get<Uint8Array>(DB_KEY).catch(() => undefined);
  dbInstance = saved ? new SQL.Database(saved) : new SQL.Database();

  if (!saved) {
    createSchema(dbInstance);
    await persistDb(dbInstance);
  } else {
    await migrateSchema(dbInstance);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => {
      if (dbInstance) void persistDb(dbInstance);
    });
  }

  return dbInstance;
}

export async function persistDb(db: Database): Promise<void> {
  const data = db.export();
  await set(DB_KEY, data);
}

async function migrateSchema(db: Database): Promise<void> {
  const tableInfo = db.exec("PRAGMA table_info(word_occurrences)");
  if (tableInfo.length > 0) {
    const columns = tableInfo[0].values;
    const lineNumberCol = columns.find(col => col[1] === 'line_number');
    const charOffsetCol = columns.find(col => col[1] === 'char_offset');
    const paragraphCol = columns.find(col => col[1] === 'paragraph_number');
    
    if (lineNumberCol && lineNumberCol[3] === 0) {
      db.exec(`
        UPDATE word_occurrences 
        SET line_number = 1 
        WHERE line_number IS NULL;
        
        UPDATE word_occurrences 
        SET char_offset = 0 
        WHERE char_offset IS NULL;
      `);
      db.exec(`
        BEGIN TRANSACTION;
        
        DROP VIEW IF EXISTS vw_word_freq;
        CREATE TABLE word_occurrences_new (
          song_id          INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
          word_id          INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
          position         INTEGER NOT NULL,
          line_number      INTEGER NOT NULL,
          char_offset      INTEGER NOT NULL,
          paragraph_number INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (song_id, position)
        );
        
        -- Copy data with default paragraph number 1
        INSERT INTO word_occurrences_new 
        SELECT song_id, word_id, position, line_number, char_offset, 1 
        FROM word_occurrences;
        
        -- Replace old table
        DROP TABLE word_occurrences;
        ALTER TABLE word_occurrences_new RENAME TO word_occurrences;
        
        -- Recreate the view
        CREATE VIEW vw_word_freq AS
        SELECT song_id,
               word_id,
               COUNT(*) AS frequency
        FROM   word_occurrences
        GROUP  BY song_id, word_id;
        
        COMMIT;
      `);
      
      await persistDb(db);
    }
    
    // Migration 2: Add paragraph_number field
    if (!paragraphCol) {
      console.log('Adding paragraph_number field to word_occurrences table...');
      
      db.exec(`
        BEGIN TRANSACTION;
        
        -- Drop the view first since it depends on word_occurrences
        DROP VIEW IF EXISTS vw_word_freq;
        
        -- Create new table with paragraph_number field
        CREATE TABLE word_occurrences_new (
          song_id          INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
          word_id          INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
          position         INTEGER NOT NULL,
          line_number      INTEGER NOT NULL,
          char_offset      INTEGER NOT NULL,
          paragraph_number INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (song_id, position)
        );
        
        -- Copy data with default paragraph number 1
        INSERT INTO word_occurrences_new 
        SELECT song_id, word_id, position, line_number, char_offset, 1 
        FROM word_occurrences;
        
        -- Replace old table
        DROP TABLE word_occurrences;
        ALTER TABLE word_occurrences_new RENAME TO word_occurrences;
        
        -- Recreate the view
        CREATE VIEW vw_word_freq AS
        SELECT song_id,
               word_id,
               COUNT(*) AS frequency
        FROM   word_occurrences
        GROUP  BY song_id, word_id;
        
        COMMIT;
      `);
      
      await persistDb(db);
    }
  }

  const tablesResult = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='lyrics'");
  if (tablesResult.length > 0 && tablesResult[0].values.length > 0) {
    db.exec('DROP TABLE IF EXISTS lyrics');
    await persistDb(db);
  }
}

function createSchema(db: Database): void {
  const schemaSql = `
-- Songs table
CREATE TABLE IF NOT EXISTS songs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL,
  artist        TEXT,
  album         TEXT,
  release_year  INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_songs_title_artist ON songs(title, artist);


-- Words dictionary
CREATE TABLE IF NOT EXISTS words (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  word  TEXT NOT NULL UNIQUE
);

-- Word occurrences
CREATE TABLE IF NOT EXISTS word_occurrences (
  song_id          INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  word_id          INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  position         INTEGER NOT NULL,
  line_number      INTEGER NOT NULL,
  char_offset      INTEGER NOT NULL,
  paragraph_number INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (song_id, position)
);

-- Word groups
CREATE TABLE IF NOT EXISTS word_groups (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

-- Members of word groups
CREATE TABLE IF NOT EXISTS word_group_members (
  group_id INTEGER NOT NULL REFERENCES word_groups(id) ON DELETE CASCADE,
  word_id  INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, word_id)
);

-- Phrases
CREATE TABLE IF NOT EXISTS phrases (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  phrase TEXT NOT NULL UNIQUE
);

-- Phrase occurrences
CREATE TABLE IF NOT EXISTS phrase_occurrences (
  song_id    INTEGER NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
  phrase_id  INTEGER NOT NULL REFERENCES phrases(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  PRIMARY KEY (song_id, phrase_id, position)
);

-- Helper view: word frequency per song
CREATE VIEW IF NOT EXISTS vw_word_freq AS
SELECT song_id,
       word_id,
       COUNT(*) AS frequency
FROM   word_occurrences
GROUP  BY song_id, word_id;
`;
  db.exec(schemaSql);
} 

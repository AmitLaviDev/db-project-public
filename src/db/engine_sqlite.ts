// @ts-nocheck
import type { Database } from 'sql.js';
import { getDb, persistDb } from './sqlite_factory';
import type { Song, Phrase, WordGroup, Lyric } from './db';

export class SQLiteDBService {
  private db: Database | null = null;
  private initialized = false;

  /**
   * Check whether the in-browser SQLite instance has been initialized.
   * Output: true if init() has completed, otherwise false.
   */
  isReady(): boolean {
    return this.initialized;
  }

  /**
   * Initialize the sql.js Database and run schema/migrations (via getDb()).
   * Idempotent: returns early if already initialized.
   */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.db = await getDb();
    this.initialized = true;
  }

  // ----------------------------- Songs ---------------------------------
  /**
   * List songs with an extra computed word_count (JOIN on word_occurrences).
   * Output: array of Song (id, title, artist, album, release_year, word_count).
   */
  async getSongs(): Promise<Song[]> {
    await this.ensureReady();
    // How this query works:
    // - We list all rows from `songs` (aliased as s).
    // - We LEFT JOIN a subquery (aliased as wc) that counts how many word occurrences each song has.
    //   LEFT JOIN means: take every row from the left table (`songs`), and attach matching rows from the right side.
    //   If a song has no matching word occurrences, the joined columns will be NULL, but the song will still appear.
    // - COALESCE(wc.cnt, 0) turns NULL counts into 0 so songs with no words show 0.
    // - ORDER BY LOWER(s.title) sorts case-insensitively by title.
    const res = this.db!.exec(`
      SELECT s.id, s.title, s.artist, s.album, s.release_year,
             COALESCE(wc.cnt, 0) AS word_count
      FROM   songs s
      LEFT JOIN (
        SELECT song_id, COUNT(*) AS cnt
        FROM   word_occurrences
        GROUP  BY song_id
      ) wc ON wc.song_id = s.id
      ORDER  BY LOWER(s.title)
    `);

    if (res.length === 0) return [];
    const { columns, values } = res[0];
    return values.map((row: any[]) => {
      const obj: any = {};
      row.forEach((v: unknown, i: number) => (obj[columns[i]] = v));
      return obj as Song;
    });
  }

  /**
   * Insert a new song and index its words into word_occurrences.
   * Inputs:
   * - song: metadata (no id/word_count)
   * - lyricContent: raw text; split by lines, tokenize words, assign positions
   *   and structural fields (line_number, char_offset, paragraph_number).
   * Notes:
   * - position is a global monotonically increasing counter across ALL songs.
   * - paragraph_number increments after blank lines.
   */
  async addSong(song: Omit<Song, 'id' | 'word_count'>, lyricContent: string): Promise<void> {
    await this.ensureReady();
    const db = this.db!;
    // Start a transaction so all inserts either succeed together or are rolled back on error.
    db.exec('BEGIN TRANSACTION');
    try {
      // Insert a new song row with metadata fields.
      const stmtInsertSong = db.prepare(`
        INSERT INTO songs(title, artist, album, release_year)
        VALUES (?, ?, ?, ?);
      `);
      stmtInsertSong.run([song.title, song.artist, song.album, song.release_year]);
      stmtInsertSong.free();
      // Read the auto-incremented id of the song we just inserted.
      const songId = db.exec('SELECT last_insert_rowid() AS id')[0].values[0][0] as number;


      // Determine the next global word position across the entire database.
      // MAX(position) + 1 gives us the next position; COALESCE handles empty table (start at 0).
      const positionRes = db.exec('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM word_occurrences');
      let position = (positionRes.length ? positionRes[0].values[0][0] : 0) as number;

      const lines = lyricContent.split('\n');
      // Look up a word by its text (lowercased) in the dictionary table `words`.
      const stmtSelectWord = db.prepare('SELECT id FROM words WHERE word = ?');
      // Insert a new word into `words` if it does not exist.
      const stmtInsertWord = db.prepare('INSERT INTO words(word) VALUES (?)');
      // Insert a word occurrence for this song, with absolute position, line number, char offset and paragraph number.
      const stmtInsertOcc = db.prepare(`
        INSERT INTO word_occurrences(song_id, word_id, position, line_number, char_offset, paragraph_number)
        VALUES (?, ?, ?, ?, ?, ?);
      `);

      let currentParagraph = 1;
      let linesInCurrentParagraph = 0;
      
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx];
        
        // Detect paragraph breaks (empty lines or lines with only whitespace)
        if (line.trim() === '') {
          if (linesInCurrentParagraph > 0) {
            currentParagraph++;
            linesInCurrentParagraph = 0;
          }
          continue; // Skip empty lines
        }
        
        linesInCurrentParagraph++;
        
        const lineWords = line.split(/\s+/g).filter(Boolean).map(word => 
          word.replace(/^[.,!?;:"()\[\]{}]+|[.,!?;:"()\[\]{}]+$/g, '')
        ).filter(Boolean);
        let currentLineOffset = 0;
        for (const wordRaw of lineWords) {
          const wordText = wordRaw.toLowerCase();
          const charOffset = line.toLowerCase().indexOf(wordText, currentLineOffset);
          currentLineOffset = charOffset + wordRaw.length;

          stmtSelectWord.bind([wordText]);
          let wordId: number | null = null;
          if (stmtSelectWord.step()) {
            wordId = stmtSelectWord.get()[0] as number;
          }
          stmtSelectWord.reset();
          if (wordId === null) {
            stmtInsertWord.run([wordText]);
            wordId = db.exec('SELECT last_insert_rowid() AS id')[0].values[0][0] as number;
          }

          stmtInsertOcc.run([songId, wordId, position, lineIdx + 1, charOffset, currentParagraph]);
          position += 1;
        }
      }

      stmtSelectWord.free();
      stmtInsertWord.free();
      stmtInsertOcc.free();

      await this.indexAllPhrasesInSong(songId, lyricContent);

      // Commit the transaction to persist all new rows.
      db.exec('COMMIT');
      await persistDb(db);
    } catch (err) {
      // Roll back if anything failed so we don't leave partial data.
      db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Hard-delete a song by id and persist the DB.
   */
  async deleteSong(id: number): Promise<void> {
    await this.ensureReady();
    // Delete the song row by its primary key id.
    this.db!.exec('DELETE FROM songs WHERE id = ?', [id]);
    await persistDb(this.db!);
  }

  // ----------------------------- Phrases --------------------------------
  /**
   * List all phrases as { id, text } sorted by phrase text.
   */
  async getPhrases(): Promise<Phrase[]> {
    await this.ensureReady();
    // Select all phrases and alias the column to `text`.
    // ORDER BY LOWER(phrase) sorts phrases in a case-insensitive manner.
    const res = this.db!.exec('SELECT id, phrase AS text FROM phrases ORDER BY LOWER(phrase)');
    if (res.length === 0) return [];
    const { columns, values } = res[0];
    return values.map((row: any[]) => {
      const obj: any = {};
      row.forEach((v: unknown, i: number) => (obj[columns[i]] = v));
      return obj as Phrase;
    });
  }

  /**
   * Add a new phrase and index its occurrences across all existing songs.
   * Indexing uses a sliding window over each song's words.
   */
  async addPhrase(text: string): Promise<void> {
    await this.ensureReady();
    const db = this.db!;
    // Wrap phrase insert + indexing in a transaction for atomicity.
    db.exec('BEGIN TRANSACTION');
    try {
      // Insert the phrase text into `phrases`.
      db.exec('INSERT INTO phrases(phrase) VALUES (?)', [text]);
      // Get the id of the newly inserted phrase.
      const phraseId = db.exec('SELECT last_insert_rowid() AS id')[0].values[0][0] as number;
      
      // Index this phrase across all existing songs by scanning each song's words and recording matches.
      await this.indexPhraseInAllSongs(phraseId, text);
      
      db.exec('COMMIT');
      await persistDb(db);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Delete a phrase definition by id.
   */
  async deletePhrase(id: number): Promise<void> {
    await this.ensureReady();
    // Delete the phrase definition by id.
    this.db!.exec('DELETE FROM phrases WHERE id = ?', [id]);
    await persistDb(this.db!);
  }

  // ----------------------------- Groups ---------------------------------
  /**
   * List word groups with their member words.
   * Output: each group has items[] populated from word_group_members.
   */
  async getGroups(): Promise<WordGroup[]> {
    await this.ensureReady();
    // List all word groups, sorted by name (case-insensitive).
    const res = this.db!.exec('SELECT id, name FROM word_groups ORDER BY LOWER(name)');
    const groups: WordGroup[] = res.length
      ? res[0].values.map((row: any[]) => ({ id: row[0] as number, name: row[1] as string, items: [] }))
      : [];

    // For each group, fetch its member words via an INNER JOIN between membership table and `words`.
    // INNER JOIN returns only rows where the link exists (i.e., the word_id in members points to a word).
    const stmtMembers = this.db!.prepare(`
      SELECT w.word FROM word_group_members m JOIN words w ON w.id = m.word_id WHERE m.group_id = ?
    `);
    for (const g of groups) {
      stmtMembers.bind([g.id]);
      while (stmtMembers.step()) {
        g.items.push(stmtMembers.get()[0] as string);
      }
      stmtMembers.reset();
    }
    stmtMembers.free();
    return groups;
  }

  /**
   * Create a new word group by name.
   */
  async addGroup(name: string): Promise<void> {
    await this.ensureReady();
    const db = this.db!;
    // Insert a new word group by name.
    db.exec('INSERT INTO word_groups(name) VALUES (?)', [name]);
    await persistDb(db);
  }

  /**
   * Remove a word group by id.
   */
  async deleteGroup(id: number): Promise<void> {
    await this.ensureReady();
    // Remove a word group row. Related members should be handled separately.
    this.db!.exec('DELETE FROM word_groups WHERE id = ?', [id]);
    await persistDb(this.db!);
  }

  /**
   * Add a word item to a group (links the word to the group).
   * Requires the word to already exist in the dictionary (words table).
   */
  async addItemToGroup(groupId: number, item: string): Promise<void> {
    await this.ensureReady();
    const db = this.db!;
    // Look up the word's id by its lowercased text in the `words` dictionary.
    const wordRes = db.exec('SELECT id FROM words WHERE word = ?', [item.toLowerCase()]);
    if (wordRes.length === 0) throw new Error(`Word "${item}" not found in the dictionary. Add a song with this word first.`);
    const wordId = wordRes[0].values[0][0] as number;
    // Link the word to the group. INSERT OR IGNORE avoids duplicate entries (no error if it already exists).
    db.exec('INSERT OR IGNORE INTO word_group_members(group_id, word_id) VALUES (?, ?)', [groupId, wordId]);
    await persistDb(db);
  }

  /**
   * Remove a word item from a group (if present).
   */
  async deleteItemFromGroup(groupId: number, itemToDelete: string): Promise<void> {
    await this.ensureReady();
    // Resolve the word id for the given text. If not found, nothing to delete.
    const wordRes = this.db!.exec('SELECT id FROM words WHERE word = ?', [itemToDelete.toLowerCase()]);
    if (wordRes.length === 0) return;
    const wordId = wordRes[0].values[0][0] as number;
    // Remove the membership link for that word and group.
    this.db!.exec('DELETE FROM word_group_members WHERE group_id = ? AND word_id = ?', [groupId, wordId]);
    await persistDb(this.db!);
  }

  // ----------------------------- Queries --------------------------------
  /**
   * Build full lyrics text for each requested song.
   * Inputs:
   * - songIds: one or more song IDs to reconstruct.
   * How it works:
   * - Query word_occurrences joined with words, ordered by absolute position.
   * - Iterate words in order. Track currentLine. For each row:
   *   - If row.line_number > currentLine, push one '\n' per missing line and reset spacing.
   *   - Add a space before the word unless it's the first word on the line.
   * - Accumulate into a single string per song.
   * Output:
   * - Array of { song_id, content } where content is the entire lyrics.
   * Notes:
   * - Blank lines (paragraph breaks) are preserved because gaps in line_number
   *   cause extra '\n' insertions.
   * - paragraph_number is not needed for rendering here; it is used for structural queries.
   */
  
  async getLyricsForSongs(songIds: number[]): Promise<Lyric[]> {
    await this.ensureReady();
    if (songIds.length === 0) return [];
    
    const results: Lyric[] = [];
    
    for (const songId of songIds) {
      // Fetch all words for a given song, together with their line number and absolute position.
      // JOIN words ON word_id translates the numeric word id into its text.
      // ORDER BY position ensures we reconstruct lyrics in the original order.
      const res = this.db!.exec(`
        SELECT w.word, wo.line_number, wo.position 
        FROM word_occurrences wo
        JOIN words w ON w.id = wo.word_id
        WHERE wo.song_id = ?
        ORDER BY wo.position
      `, [songId]);
      
      if (res.length === 0 || res[0].values.length === 0) {
        results.push({ song_id: songId, content: '' });
        continue;
      }
      
      const words = res[0].values;
      let content = '';
      let currentLine = 1;
      let isFirstWord = true;
      
      for (const [word, lineNumber] of words) {
        const wordStr = word as string;
        const line = lineNumber as number;
        
        while (currentLine < line) {
          content += '\n';
          currentLine++;
          isFirstWord = true;
        }
        
        if (!isFirstWord) {
          content += ' ';
        }
        
        content += wordStr;
        isFirstWord = false;
      }
      
      results.push({ song_id: songId, content });
    }
    
    return results;
  }

  /**
   * Return every word with its absolute position for the selected songs.
   * Inputs:
   * - songIds: one or more song IDs.
   * How it works:
   * - Select (word, position) from word_occurrences joined with words, ordered by position.
   * Output:
   * - Flat list per query (not grouped) of { word, position }.
   * Use cases:
   * - Index building, debugging ordering, piping into higher-level transforms.
   */
  
  async getFullWordList(songIds: number[]): Promise<{ word: string; position: number }[]> {
    await this.ensureReady();
    if (songIds.length === 0) return [];
    const placeholders = songIds.map(() => '?').join(',');
    // Return every word and its absolute position for the given set of songs.
    // INNER JOIN maps occurrence rows to word text; IN (...) filters to selected song ids.
    // ORDER BY position gives a global stream per song in chronological order.
    const res = this.db!.exec(
      `SELECT w.word, o.position FROM word_occurrences o JOIN words w ON w.id = o.word_id WHERE o.song_id IN (${placeholders}) ORDER BY o.position`,
      songIds,
    );
    return res.length ? res[0].values.map((v) => ({ word: v[0] as string, position: v[1] as number })) : [];
  }

  async getFullWordListBySong(songIds: number[]): Promise<{ word: string; position: number; song_id: number; song_title: string }[]> {
    await this.ensureReady();
    if (songIds.length === 0) return [];
    const placeholders = songIds.map(() => '?').join(',');
    // Like getFullWordList, but also includes which song (id and title) each word belongs to.
    // We JOIN `songs` to attach the human-friendly song title.
    // ORDER BY song_id then position groups words by song and keeps their order.
    const res = this.db!.exec(
      `SELECT w.word, o.position, o.song_id, s.title as song_title 
       FROM word_occurrences o 
       JOIN words w ON w.id = o.word_id 
       JOIN songs s ON s.id = o.song_id 
       WHERE o.song_id IN (${placeholders}) 
       ORDER BY o.song_id, o.position`,
      songIds,
    );
    return res.length ? res[0].values.map((v) => ({ 
      word: v[0] as string, 
      position: v[1] as number, 
      song_id: v[2] as number, 
      song_title: v[3] as string 
    })) : [];
  }

  /**
   * Find all places a given word appears in the selected songs.
   * Inputs:
   * - word: case-insensitive (lowercased in query)
   * - songIds: restrict search to these songs (IN (...)).
   * How it works:
   * - Join word_occurrences → words → songs, filter by words.word, order by (song_id, position).
   * Output:
   * - Array of { song_id, position, song_title } for each match.
   */
  
  async searchWordPositions(word: string, songIds: number[]): Promise<Array<{ song_id: number; position: number; song_title: string }>> {
    await this.ensureReady();
    if (songIds.length === 0) return [];
    const placeholders = songIds.map(() => '?').join(',');
    // Find positions where a specific word appears within the selected songs.
    // JOINs translate word_id to the word's text and song_id to the song title.
    // WHERE w.word = ? filters by the exact word text (we pass lowercased input).
    // ORDER BY song_id, position returns results grouped by song in reading order.
    const res = this.db!.exec(`
      SELECT wo.song_id, wo.position, s.title as song_title
      FROM word_occurrences wo
      JOIN words w ON w.id = wo.word_id
      JOIN songs s ON s.id = wo.song_id
      WHERE w.word = ? AND wo.song_id IN (${placeholders})
      ORDER BY wo.song_id, wo.position
    `, [word.toLowerCase(), ...songIds]);
    if (res.length === 0) return [];
    return res[0].values.map(([song_id, position, song_title]) => ({ song_id: song_id as number, position: position as number, song_title: song_title as string }));
  }

  /**
   * Convert a structural reference into absolute word positions.
   * Inputs:
   * - paragraphNum: verse index (1-based), increments after blank lines on ingest.
   * - relativeLineNum: 1-based line index within the verse.
   * - wordPosInLine: 1-based word index within that line.
   * How it works:
   * - Step 1: Map (paragraphNum, relativeLineNum) to a global line_number by
   *   selecting DISTINCT line_number for the paragraph and taking the Nth entry.
   * - Step 2: For that (paragraph_number, line_number), compute ROW_NUMBER() over
   *   words ordered by position to label each word's index within the line.
   * - Step 3: Pick the row whose word_position_in_line equals wordPosInLine and
   *   return its absolute position.
   * Output:
   * - Array of { song_id, position, word, song_title } for any song that has a match.
   * Edge cases:
   * - If relativeLineNum exceeds the paragraph's line count, the song is skipped.
   */
  
  async locateWordByRelativeIndex(songIds: number[], paragraphNum: number, relativeLineNum: number, wordPosInLine: number): Promise<Array<{ song_id: number; position: number; word: string; song_title: string }>> {
    await this.ensureReady();
    const results: Array<{ song_id: number; position: number; word: string; song_title: string }> = [];
    for (const songId of songIds) {
      // Step 1: resolve which absolute line_number corresponds to the Nth line inside a paragraph.
      // DISTINCT line_number returns each line once; ORDER BY line_number sorts them; we then pick the Nth.
      const lineLookup = this.db!.exec(
        `SELECT DISTINCT line_number FROM word_occurrences WHERE song_id = ? AND paragraph_number = ? ORDER BY line_number`,
        [songId, paragraphNum]
      );
      if (lineLookup.length === 0 || lineLookup[0].values.length < relativeLineNum) {
        continue;
      }
      const globalLineNumber = lineLookup[0].values[relativeLineNum - 1][0] as number;

      // Step 2: select all words on that specific paragraph+line.
      // We compute ROW_NUMBER() OVER (PARTITION BY song_id, paragraph_number, line_number ORDER BY position)
      // which labels each word's 1-based index within that line. This is a window function in SQLite.
      // Then we scan the result to find the row whose word_position_in_line equals the desired index.
      const res = this.db!.exec(`
        SELECT wo.song_id, wo.position, w.word, s.title,
               ROW_NUMBER() OVER (PARTITION BY wo.song_id, wo.paragraph_number, wo.line_number ORDER BY wo.position) as word_position_in_line
        FROM word_occurrences wo
        JOIN words w ON w.id = wo.word_id
        JOIN songs s ON s.id = wo.song_id
        WHERE wo.paragraph_number = ? AND wo.line_number = ? AND wo.song_id = ?
        ORDER BY wo.position
      `, [paragraphNum, globalLineNumber, songId]);

      if (res.length > 0 && res[0].values.length > 0) {
        const row = res[0].values.find((r: any[]) => r[4] === wordPosInLine);
        if (row) {
          const [song_id, position, word, song_title] = [row[0] as number, row[1] as number, row[2] as string, row[3] as string];
          results.push({ song_id, position, word, song_title });
        }
      }
    }
    return results;
  }

  /**
   * Return the Nth word in each song (1-based index inside the song).
   * Inputs:
   * - index: 1-based absolute word index (by position) within a song.
   * How it works:
   * - Use LIMIT 1 OFFSET (index-1) on the words ordered by position for that song.
   * Output:
   * - For each song, the word at that absolute position, its paragraph_number, and metadata.
   */
  
  async locateWordByAbsolutePositionInSong(songIds: number[], index: number): Promise<Array<{ song_id: number; position: number; word: string; song_title: string; paragraph_number: number }>> {
    await this.ensureReady();
    const out: Array<{ song_id: number; position: number; word: string; song_title: string; paragraph_number: number }> = [];
    for (const songId of songIds) {
      // Choose the Nth word inside a given song by ordering all its words by absolute position
      // and using LIMIT 1 OFFSET (index - 1). This yields exactly one row if the index exists.
      const res = this.db!.exec(`
        SELECT wo.song_id, w.word, wo.position, wo.paragraph_number, s.title as song_title
        FROM word_occurrences wo
        JOIN words w ON w.id = wo.word_id
        JOIN songs s ON s.id = wo.song_id
        WHERE wo.song_id = ?
        ORDER BY wo.position
        LIMIT 1 OFFSET ?
      `, [songId, index - 1]);
      if (res.length > 0 && res[0].values.length > 0) {
        const [song_id, word, position, paragraph_number, song_title] = res[0].values[0];
        out.push({ song_id: song_id as number, word: word as string, position: position as number, song_title: song_title as string, paragraph_number: paragraph_number as number });
      }
    }
    return out;
  }

  /**
   * Build a structural index for a given word across songs.
   * Inputs:
   * - word: case-insensitive (lowercased)
   * - songIds: scope of search
   * How it works:
   * - For each match row in word_occurrences:
   *   - relative_line_in_paragraph is computed by counting DISTINCT line_number up to the row's line.
   *   - word_position_in_line is computed by counting rows in the same paragraph+line up to the row's position.
   * Output:
   * - Array of { song_id, paragraph_number, relative_line, word_pos_in_line, song_title }.
   * Use cases:
   * - Power the verse/line/word structural view in the UI.
   */
  
  async getWordIndexStructural(word: string, songIds: number[]): Promise<Array<{ song_id: number; paragraph_number: number; relative_line: number; word_pos_in_line: number; song_title: string }>> {
    await this.ensureReady();
    if (songIds.length === 0) return [];
    const placeholders = songIds.map(() => '?').join(',');
    // Build a structural index for a given word:
    // - Filter rows where the word text equals the requested value within selected songs.
    // - For each matching occurrence (wo), compute:
    //   relative_line_in_paragraph: the count of DISTINCT line_number up to wo.line_number within the same paragraph.
    //   word_position_in_line: the count of rows on the same paragraph+line up to wo.position (1-based index in line).
    // - JOIN songs to attach a friendly title; ORDER BY groups by song and verse structure.
    const res = this.db!.exec(`
      SELECT 
        wo.song_id,
        wo.paragraph_number,
        (
          SELECT COUNT(DISTINCT w3.line_number) FROM word_occurrences w3
          WHERE w3.song_id = wo.song_id
            AND w3.paragraph_number = wo.paragraph_number
            AND w3.line_number <= wo.line_number
        ) AS relative_line_in_paragraph,
        (
          SELECT COUNT(*) FROM word_occurrences w2
          WHERE w2.song_id = wo.song_id
            AND w2.paragraph_number = wo.paragraph_number
            AND w2.line_number = wo.line_number
            AND w2.position <= wo.position
        ) AS word_position_in_line,
        s.title as song_title
      FROM word_occurrences wo
      JOIN words w ON w.id = wo.word_id
      JOIN songs s ON s.id = wo.song_id
      WHERE w.word = ? AND wo.song_id IN (${placeholders})
      ORDER BY wo.song_id, wo.paragraph_number, relative_line_in_paragraph, wo.position
    `, [word.toLowerCase(), ...songIds]);
    if (res.length === 0) return [];
    return res[0].values.map(([song_id, paragraph_number, rel_line, word_pos, song_title]) => ({
      song_id: song_id as number,
      paragraph_number: paragraph_number as number,
      relative_line: rel_line as number,
      word_pos_in_line: word_pos as number,
      song_title: song_title as string,
    }));
  }

  /**
   * Return where a phrase appears using the precomputed phrase_occurrences table.
   * Inputs:
   * - phraseId: ID from the phrases table.
   * - songIds: scope of search.
   * How it works:
   * - Read from phrase_occurrences (populated when adding/indexing phrases), join songs and phrases
   *   for friendly fields, and order by (song_id, position).
   * Output:
   * - Array of { song_id, position, song_title, phrase_text }.
   */
  
  async searchPhraseOccurrences(phraseId: number, songIds: number[]): Promise<{
    song_id: number;
    position: number;
    song_title: string;
    phrase_text: string;
  }[]> {
    await this.ensureReady();
    if (songIds.length === 0) return [];
    
    const placeholders = songIds.map(() => '?').join(',');
    // Look up where a phrase appears using the precomputed ` + "`phrase_occurrences`" + ` table.
    // JOIN songs and phrases to attach human-friendly fields (title and phrase text).
    // Filter by phrase_id and limit scope to selected songs; order results for stable display.
    const res = this.db!.exec(`
      SELECT po.song_id, po.position, s.title as song_title, p.phrase as phrase_text
      FROM phrase_occurrences po
      JOIN songs s ON s.id = po.song_id  
      JOIN phrases p ON p.id = po.phrase_id
      WHERE po.phrase_id = ? AND po.song_id IN (${placeholders})
      ORDER BY po.song_id, po.position
    `, [phraseId, ...songIds]);
    
    if (res.length === 0) return [];
    const { values } = res[0];
    return values.map(([song_id, position, song_title, phrase_text]) => ({
      song_id: song_id as number,
      position: position as number,
      song_title: song_title as string,
      phrase_text: phrase_text as string,
    }));
  }

  /**
   * Show surrounding words for a target word.
   * Inputs:
   * - songId: which song.
   * - position: absolute word position in that song.
   * - contextWords: number of words before/after to include.
   * How it works:
   * - Fetch all words for the song ordered by position, find the target index,
   *   slice a window around it, and return before/match/after arrays.
   * - Also compute: line_number, paragraph_number, word_position_in_song,
   *   word_position_in_verse (index among words with same paragraph_number).
   * Output:
   * - Context bundle suitable for highlighting in UI.
   */
  
  async getWordContext(songId: number, position: number, contextWords: number = 5): Promise<{
    before: string[];
    match: string[];
    after: string[];
    line_number: number;
    paragraph_number: number;
    word_position_in_song: number;
    word_position_in_verse: number;
  } | null> {
    await this.ensureReady();
    const db = this.db!;
    
    // Retrieve all words for the song with their position, line, and paragraph.
    // JOIN translates word id to word text; ORDER BY position gives the reading order.
    const wordsRes = db.exec(`
      SELECT w.word, o.position, o.line_number, o.paragraph_number
      FROM word_occurrences o 
      JOIN words w ON w.id = o.word_id
      WHERE o.song_id = ?
      ORDER BY o.position
    `, [songId]);
    
    if (wordsRes.length === 0) return null;
    const words = wordsRes[0].values.map(([word, pos, line, paragraph]) => ({
      word: word as string,
      position: pos as number,
      line_number: line as number,
      paragraph_number: paragraph as number,
    }));
    
    const targetIndex = words.findIndex(w => w.position === position);
    if (targetIndex === -1) return null;
    
    const targetWord = words[targetIndex];
    
    // Calculate word position within the verse (paragraph)
    const wordsInSameVerse = words.filter(w => w.paragraph_number === targetWord.paragraph_number);
    const wordPositionInVerse = wordsInSameVerse.findIndex(w => w.position === position) + 1;
    
    const startIdx = Math.max(0, targetIndex - contextWords);
    const endIdx = Math.min(words.length - 1, targetIndex + contextWords);
    
    return {
      before: words.slice(startIdx, targetIndex).map(w => w.word),
      match: [words[targetIndex].word],
      after: words.slice(targetIndex + 1, endIdx + 1).map(w => w.word),
      line_number: words[targetIndex].line_number,
      paragraph_number: words[targetIndex].paragraph_number,
      word_position_in_song: targetIndex + 1,
      word_position_in_verse: wordPositionInVerse,
    };
  }

  /**
   * Like getWordContext but for a phrase segment.
   * Inputs:
   * - songId: which song.
   * - position: absolute position of the phrase's first word.
   * - phraseLength: number of words in the phrase.
   * - contextWords: number of words before/after to include.
   * How it works:
   * - Same windowing as getWordContext, but the match region spans
   *   [phraseStartIndex .. phraseEndIndex].
   * - Structural info is reported for the phrase's first word.
   */
  
  async getPhraseContext(songId: number, position: number, phraseLength: number, contextWords: number = 5): Promise<{
    before: string[];
    match: string[];
    after: string[];
    line_number: number;
    paragraph_number: number;
    word_position_in_song: number;
    word_position_in_verse: number;
  } | null> {
    await this.ensureReady();
    const db = this.db!;
    
    // Same base query as getWordContext: enumerate words for the song in order with structure fields.
    const wordsRes = db.exec(`
      SELECT w.word, o.position, o.line_number, o.paragraph_number
      FROM word_occurrences o 
      JOIN words w ON w.id = o.word_id
      WHERE o.song_id = ?
      ORDER BY o.position
    `, [songId]);
    
    if (wordsRes.length === 0) return null;
    const words = wordsRes[0].values.map(([word, pos, line, paragraph]) => ({
      word: word as string,
      position: pos as number,
      line_number: line as number,
      paragraph_number: paragraph as number,
    }));
    
    const phraseStartIndex = words.findIndex(w => w.position === position);
    if (phraseStartIndex === -1) return null;
    
    const phraseEndIndex = phraseStartIndex + phraseLength - 1;
    const startIdx = Math.max(0, phraseStartIndex - contextWords);
    const endIdx = Math.min(words.length - 1, phraseEndIndex + contextWords);
    
    const targetWord = words[phraseStartIndex];
    
    // Calculate word position within the verse (paragraph)
    const wordsInSameVerse = words.filter(w => w.paragraph_number === targetWord.paragraph_number);
    const wordPositionInVerse = wordsInSameVerse.findIndex(w => w.position === position) + 1;
    
    return {
      before: words.slice(startIdx, phraseStartIndex).map(w => w.word),
      match: words.slice(phraseStartIndex, phraseEndIndex + 1).map(w => w.word),
      after: words.slice(phraseEndIndex + 1, endIdx + 1).map(w => w.word),
      line_number: words[phraseStartIndex].line_number,
      paragraph_number: words[phraseStartIndex].paragraph_number,
      word_position_in_song: phraseStartIndex + 1,
      word_position_in_verse: wordPositionInVerse,
    };
  }

  // ----------------------------- Import / Export ------------------------
  async exportData(): Promise<any> {
    await this.ensureReady();
    const db = this.db!;
    const queryAll = (sql: string) => {
      // Run a simple SELECT and map rows into objects keyed by column names.
      const res = db.exec(sql);
      if (res.length === 0) return [];
      const { columns, values } = res[0];
      return values.map((row) => {
        const obj: any = {};
        row.forEach((v: unknown, i: number) => (obj[columns[i]] = v));
        return obj;
      });
    };

    return {
      // Export full `songs` table.
      songs: queryAll('SELECT * FROM songs'),
      // Export phrases with alias to match API shape.
      phrases: queryAll('SELECT id, phrase AS text FROM phrases'),
      // Export groups using service method (which includes items).
      wordGroups: await this.getGroups(),
      // Export full word dictionary.
      words: queryAll('SELECT * FROM words'),
      // Export occurrences with structural fields.
      wordOccurrences: queryAll('SELECT song_id, word_id, position, line_number, char_offset, paragraph_number FROM word_occurrences'),
      // Export precomputed phrase occurrences.
      phraseOccurrences: queryAll('SELECT song_id, phrase_id, position FROM phrase_occurrences'),
    };
  }

  async importData(data: any): Promise<void> {
    await this.ensureReady();
    const db = this.db!;
    // Bulk import wrapped in a transaction for consistency.
    db.exec('BEGIN TRANSACTION');
    try {
      // Clear all existing data in dependency order to satisfy foreign keys/logical relations.
      db.exec(`
        DELETE FROM word_group_members;
        DELETE FROM word_groups;
        DELETE FROM phrase_occurrences;
        DELETE FROM phrases;
        DELETE FROM word_occurrences;
        DELETE FROM words;
        DELETE FROM songs;
      `);
      const insert = (sql: string, rows: any[], mapper: (row: any) => any[]) => {
        // Helper to prepare a statement and insert all rows efficiently.
        const stmt = db.prepare(sql);
        for (const r of rows) stmt.run(mapper(r));
        stmt.free();
      };

      // Restore base tables first.
      insert('INSERT INTO songs(id,title,artist,album,release_year) VALUES(?,?,?,?,?)', data.songs || [], (r) => [r.id, r.title, r.artist, r.album, r.release_year]);
      insert('INSERT INTO phrases(id,phrase) VALUES(?,?)', data.phrases || [], (r) => [r.id, r.text]);
      insert('INSERT INTO word_groups(id,name) VALUES(?,?)', data.wordGroups || [], (r) => [r.id, r.name]);
      
      // Restore dictionary words.
      insert('INSERT INTO words(id,word) VALUES(?,?)', data.words || [], (r) => [r.id, r.word]);
      
      if (Array.isArray(data.wordGroups)) {
        // Rehydrate group membership by resolving each word item to its id.
        const stmtWordId = db.prepare('SELECT id FROM words WHERE word = ?');
        const stmtInsertMember = db.prepare('INSERT OR IGNORE INTO word_group_members(group_id, word_id) VALUES (?,?)');
        for (const g of data.wordGroups) {
          for (const item of g.items || []) {
            let wordId: number | null = null;
            stmtWordId.bind([item.toLowerCase()]);
            if (stmtWordId.step()) wordId = stmtWordId.get()[0] as number;
            stmtWordId.reset();
            if (wordId !== null) {
              // INSERT OR IGNORE prevents duplicates if membership already exists.
              stmtInsertMember.run([g.id, wordId]);
            }
          }
        }
        stmtWordId.free();
        stmtInsertMember.free();
      }
      // Restore word occurrences with structural fields.
      insert(
        'INSERT INTO word_occurrences(song_id,word_id,position,line_number,char_offset,paragraph_number) VALUES (?,?,?,?,?,?)',
        data.wordOccurrences || [],
        (r) => [
          r.song_id,
          r.word_id,
          r.position,
          r.line_number ?? 1,
          r.char_offset ?? 0,
          r.paragraph_number ?? 1,
        ],
      );

      // Restore phrase occurrences (precomputed positions of phrases in songs).
      insert(
        'INSERT INTO phrase_occurrences(song_id,phrase_id,position) VALUES (?,?,?)',
        data.phraseOccurrences || [],
        (r) => [r.song_id, r.phrase_id, r.position],
      );

      // Finalize import.
      db.exec('COMMIT');
      await persistDb(db);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // ----------------------------- Private Helpers ------------------------
  
  private async indexPhraseInAllSongs(phraseId: number, phraseText: string): Promise<void> {
    const db = this.db!;
    
    // List all song ids to scan for the phrase.
    const songsRes = db.exec('SELECT id FROM songs');
    if (songsRes.length === 0) return;
    
    const stmtInsertOcc = db.prepare(`
      INSERT INTO phrase_occurrences(song_id, phrase_id, position) VALUES (?, ?, ?)
    `);
    
    const phraseWords = this.tokenizeText(phraseText);
    
    songsRes[0].values.forEach(([songId]) => {
      // For this song, get every word with its absolute position in order.
      // JOIN maps word ids to their text for matching.
      const wordsRes = db.exec(`
        SELECT w.word, o.position
        FROM word_occurrences o 
        JOIN words w ON w.id = o.word_id
        WHERE o.song_id = ?
        ORDER BY o.position
      `, [songId]);
      
      if (wordsRes.length === 0) return;
      
      const words = wordsRes[0].values.map(([word, position]) => ({
        word: (word as string).toLowerCase(),
        position: position as number
      }));
      
      for (let i = 0; i <= words.length - phraseWords.length; i++) {
        let matches = true;
        for (let j = 0; j < phraseWords.length; j++) {
          if (words[i + j].word !== phraseWords[j].toLowerCase()) {
            matches = false;
            break;
          }
        }
        if (matches) {
          stmtInsertOcc.run([songId, phraseId, words[i].position]);
        }
      }
    });
    
    stmtInsertOcc.free();
  }
  
  private async indexAllPhrasesInSong(songId: number, lyrics: string): Promise<void> {
    const db = this.db!;
    
    // Fetch all phrases to be matched against this song's word stream.
    const phrasesRes = db.exec('SELECT id, phrase FROM phrases');
    if (phrasesRes.length === 0) return;
    
    // Get all word occurrences for this song in position order
    // JOIN translates word ids to text; ORDER BY preserves original order.
    const wordsRes = db.exec(`
      SELECT w.word, o.position
      FROM word_occurrences o 
      JOIN words w ON w.id = o.word_id
      WHERE o.song_id = ?
      ORDER BY o.position
    `, [songId]);
    
    if (wordsRes.length === 0) return;
    
    const words = wordsRes[0].values.map(([word, position]) => ({
      word: (word as string).toLowerCase(),
      position: position as number
    }));
    
    const stmtInsertOcc = db.prepare(`
      INSERT INTO phrase_occurrences(song_id, phrase_id, position) VALUES (?, ?, ?)
    `);
    
    phrasesRes[0].values.forEach(([phraseId, phraseText]) => {
      const phraseWords = this.tokenizeText(phraseText as string);
      
      for (let i = 0; i <= words.length - phraseWords.length; i++) {
        let matches = true;
        for (let j = 0; j < phraseWords.length; j++) {
          if (words[i + j].word !== phraseWords[j].toLowerCase()) {
            matches = false;
            break;
          }
        }
        if (matches) {
          stmtInsertOcc.run([songId, phraseId, words[i].position]);
        }
      }
    });
    
    stmtInsertOcc.free();
  }
  
  private tokenizeText(text: string): string[] {
    return text.split(/\s+/g).filter(Boolean).map(word => 
      word.replace(/^[.,!?;:"()\[\]{}]+|[.,!?;:"()\[\]{}]+$/g, '')
    ).filter(Boolean);
  }
  
  // ---------------------------------------------------------------------
  private async ensureReady() {
    if (!this.initialized) await this.init();
  }
} 

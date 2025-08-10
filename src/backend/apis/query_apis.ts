import { dbService, type Song, type Phrase, type WordGroup } from '@/db/index';

export class ConcordanceService {

  async findWordOccurrences(word: string, songIds: number[], limit: number, contextWords: number): Promise<{
    text: string;
    data: Array<{
      songTitle: string;
      lineNumber: number;
      verseNumber: number;
      wordPositionInSong: number;
      wordPositionInVerse: number;
      word: string;
      before: string[];
      match: string[];
      after: string[];
    }>;
    totalCount: number;
  }> {
    if (!word.trim()) {
      return { text: "Please enter a word to search for.", data: [], totalCount: 0 };
    }
    if (songIds.length === 0) {
      return { text: "Please select at least one song.", data: [], totalCount: 0 };
    }

    const matches = await dbService.searchWordPositions(word, songIds);
    if (matches.length === 0) {
      return { text: `No occurrences of word "${word}" found.`, data: [], totalCount: 0 };
    }

    const occurrences: any[] = [];
    for (let i = 0; i < Math.min(matches.length, limit); i++) {
      const { song_id, position, song_title } = matches[i];
      const context = await (dbService as any).getWordContext(song_id, position, contextWords);
      if (context) {
        occurrences.push({
          songTitle: song_title,
          lineNumber: context.line_number,
          verseNumber: context.paragraph_number,
          wordPositionInSong: context.word_position_in_song,
          wordPositionInVerse: context.word_position_in_verse,
          word: word,
          before: context.before,
          match: context.match,
          after: context.after,
        });
      }
    }

    return {
      text: `Found ${matches.length} occurrences of word "${word}"`,
      data: occurrences,
      totalCount: matches.length,
    };
  }

  async findPhraseOccurrences(phraseId: number, songIds: number[], phrases: Phrase[], limit: number, contextWords: number): Promise<{
    text: string;
    data: Array<{
      songTitle: string;
      lineNumber: number;
      verseNumber: number;
      wordPositionInSong: number;
      wordPositionInVerse: number;
      word: string;
      before: string[];
      match: string[];
      after: string[];
    }>;
    totalCount: number;
  }> {
    const phrase = phrases.find(p => p.id === phraseId);
    if (!phrase) {
      return { text: "Phrase not found.", data: [], totalCount: 0 };
    }
    
    const db = dbService as any;
    const phraseMatches = await db.searchPhraseOccurrences(phraseId, songIds);
    
    if (phraseMatches.length === 0) {
      return { text: `No occurrences of phrase "${phrase.text}" found.`, data: [], totalCount: 0 };
    }
    
    const phraseWords = phrase.text.split(/[\s.,!?;:"'()\[\]{}]+/g).filter(Boolean);
    const occurrences = [];
    
    for (let i = 0; i < Math.min(phraseMatches.length, limit); i++) {
      const match = phraseMatches[i];
      const context = await db.getPhraseContext(match.song_id, match.position, phraseWords.length, contextWords);
      if (context) {
        occurrences.push({
          songTitle: match.song_title,
          lineNumber: context.line_number,
          verseNumber: context.paragraph_number,
          wordPositionInSong: context.word_position_in_song,
          wordPositionInVerse: context.word_position_in_verse,
          word: phrase.text,
          before: context.before,
          match: context.match,
          after: context.after,
        });
      }
    }
    
    return {
      text: `Found ${phraseMatches.length} occurrences of phrase "${phrase.text}"`,
      data: occurrences,
      totalCount: phraseMatches.length,
    };
  }

  async findGroupOccurrences(group: WordGroup, songIds: number[], limit: number, contextWords: number): Promise<{
    text: string;
    data: Array<{
      songTitle: string;
      lineNumber: number;
      verseNumber: number;
      wordPositionInSong: number;
      wordPositionInVerse: number;
      before: string[];
      match: string[];
      after: string[];
      word: string;
    }>;
    totalCount: number;
  }> {
    let allOccurrences = [];
    let totalFound = 0;
    
    for (const word of group.items) {
      const wordResults = await this.findWordOccurrences(word.toLowerCase(), songIds, limit, contextWords);
      if (wordResults.data.length > 0) {
        for (const occurrence of wordResults.data) {
          allOccurrences.push({
            songTitle: occurrence.songTitle,
            lineNumber: occurrence.lineNumber,
            verseNumber: occurrence.verseNumber,
            wordPositionInSong: occurrence.wordPositionInSong,
            wordPositionInVerse: occurrence.wordPositionInVerse,
            before: occurrence.before,
            match: occurrence.match,
            after: occurrence.after,
            word: word,
          });
        }
        totalFound += wordResults.totalCount;
      }
    }
    
    if (allOccurrences.length === 0) {
      return {
        text: `No occurrences found for any words in group "${group.name}".`,
        data: [],
        totalCount: 0,
      };
    }
    
    return {
      text: `Found ${totalFound} occurrences for group "${group.name}"`,
      data: allOccurrences,
      totalCount: totalFound,
    };
  }

  async showAllWordsDistinct(songIds: number[], limit: number): Promise<string> {
    const words = await dbService.getFullWordList(songIds);
    const distinctWords = [...new Set(words.map(w => w.word))];
    return `Total distinct words: ${distinctWords.length}\n\n` + distinctWords.slice(0, limit).join(', ');
  }

  async showAllWordsIndex(songIds: number[], limit: number): Promise<string> {
    const words = await (dbService as any).getFullWordListBySong(songIds);
    if (words.length === 0) return 'No words found in selected songs.';
    
    let result = `Total words: ${words.length}\n\n`;
    let currentSongId = -1;
    let songWordIndex = 1;
    let wordCount = 0;
    
    for (const word of words) {
      if (wordCount >= limit) break;
      
      if (word.song_id !== currentSongId) {
        if (currentSongId !== -1) {
          result += '\n';
        }
        result += `=== ${word.song_title} ===\n`;
        currentSongId = word.song_id;
        songWordIndex = 1;
      }
      
      result += `${songWordIndex}: ${word.word}\n`;
      songWordIndex++;
      wordCount++;
    }
    
    return result;
  }

  async locateWordByIndex(indexStr: string, songIds: number[], indexMode: 'structural' | 'word', contextWords: number): Promise<{
    text: string;
    data: Array<{
      songTitle: string;
      lineNumber: number;
      verseNumber: number;
      wordPositionInSong: number;
      wordPositionInVerse: number;
      before: string[];
      match: string[];
      after: string[];
      position: number;
      songPosition: number;
      paragraphNumber: number;
    }>;
    totalCount: number;
  }> {
    if (indexMode === 'structural') {
      const parts = indexStr.split(',');
      if (parts.length !== 3) {
        return { text: "Please enter paragraph, line, and word position numbers.", data: [], totalCount: 0 };
      }
      const paragraphNum = parseInt(parts[0], 10);
      const relativeLineNum = parseInt(parts[1], 10);
      const wordPosInLine = parseInt(parts[2], 10);
      if ([paragraphNum, relativeLineNum, wordPosInLine].some(v => isNaN(v) || v <= 0)) {
        return { text: "Please enter valid positive numbers for paragraph, line, and word position.", data: [], totalCount: 0 };
      }
      if (songIds.length === 0) {
        return { text: "Please select at least one song.", data: [], totalCount: 0 };
      }

      const rows = await (dbService as any).locateWordByRelativeIndex(songIds, paragraphNum, relativeLineNum, wordPosInLine);
      const results: any[] = [];
      const songInfo: string[] = [];
      for (const row of rows) {
        const context = await (dbService as any).getWordContext(row.song_id, row.position, contextWords);
        if (context) {
          results.push({
            songTitle: row.song_title,
            lineNumber: context.line_number,
            verseNumber: context.paragraph_number,
            wordPositionInSong: context.word_position_in_song,
            wordPositionInVerse: context.word_position_in_verse,
            word: row.word,
            before: context.before,
            match: context.match,
            after: context.after,
            position: row.position,
            songPosition: context.word_position_in_song,
            paragraphNumber: context.paragraph_number,
          });
          songInfo.push(`${row.song_title}: "${row.word}" (P${paragraphNum}, L${relativeLineNum}, W${wordPosInLine})`);
        }
      }

      if (results.length === 0) {
        return { text: `No word found at paragraph ${paragraphNum}, line ${relativeLineNum}, word position ${wordPosInLine} in any selected song.`, data: [], totalCount: 0 };
      }

      return {
        text: `Word at paragraph ${paragraphNum}, line ${relativeLineNum}, position ${wordPosInLine} (found in ${results.length} of ${songIds.length} songs)\n${songInfo.join(', ')}`,
        data: results,
        totalCount: results.length,
      };
    } else {
      const index = parseInt(indexStr, 10);
      if (isNaN(index) || index <= 0) {
        return { text: "Please enter a valid positive number for the word position.", data: [], totalCount: 0 };
      }
      if (songIds.length === 0) {
        return { text: "Please select at least one song.", data: [], totalCount: 0 };
      }

      const rows = await (dbService as any).locateWordByAbsolutePositionInSong(songIds, index);
      const results: any[] = [];
      const songInfo: string[] = [];
      for (const r of rows) {
        const context = await (dbService as any).getWordContext(r.song_id, r.position, contextWords);
        if (context) {
          results.push({
            songTitle: r.song_title,
            lineNumber: context.line_number,
            verseNumber: context.paragraph_number,
            wordPositionInSong: context.word_position_in_song,
            wordPositionInVerse: context.word_position_in_verse,
            word: r.word,
            before: context.before,
            match: context.match,
            after: context.after,
            position: r.position,
            songPosition: context.word_position_in_song,
            paragraphNumber: r.paragraph_number,
          });
          songInfo.push(`${r.song_title}: "${r.word}" (position ${context.word_position_in_song})`);
        }
      }

      if (results.length === 0) {
        return { text: `No word found at position ${index} in any selected song.`, data: [], totalCount: 0 };
      }

      return {
        text: `Words at position ${index} (found in ${results.length} of ${songIds.length} songs)\n${songInfo.join(', ')}`,
        data: results,
        totalCount: results.length,
      };
    }
  }

  async showFullSongLyrics(songIds: number[], songs: Song[]): Promise<{
    text: string;
    data: Array<{
      songTitle: string;
      lineNumber: number;
      before: string[];
      match: string[];
      after: string[];
      content: string;
    }>;
    totalCount: number;
  }> {
    if (songIds.length === 0) {
      return { text: "Please select at least one song.", data: [], totalCount: 0 };
    }
    
    const selectedSongs = songs.filter(s => songIds.includes(s.id));
    const allLyrics = await dbService.getLyricsForSongs(songIds);
    const lyricsMap = new Map(allLyrics.map(l => [l.song_id, l.content]));
    
    const lyricsData = selectedSongs.map(song => {
      const lyrics = lyricsMap.get(song.id) || "";
      return {
        songTitle: song.title,
        lineNumber: 1,
        before: [],
        match: [],
        after: [],
        content: lyrics,
      };
    });
    
    return {
      text: `Showing lyrics for ${selectedSongs.length} song${selectedSongs.length !== 1 ? 's' : ''}`,
      data: lyricsData,
      totalCount: selectedSongs.length,
    };
  }

  async getStats(songIds: number[], songs: Song[]): Promise<{ text: string; data: Array<{song: string, count: number}> }> {
    const selectedSongs = songs.filter(s => songIds.includes(s.id));
    
    let totalWords = 0;
    const songData = [];
    
    for (const song of selectedSongs) {
      const wordCount = song.word_count || 0;
      totalWords += wordCount;
      songData.push({ song: song.title, count: wordCount });
    }
    
    songData.sort((a, b) => b.count - a.count);
    
    const text = `Word Count Statistics:\n\n` +
      `Total words (all selected songs): ${totalWords}\n\n` +
      songData.map(item => `${item.song}: ${item.count} words`).join('\n');
    
    return { text, data: songData };
  }

  async getWordFrequency(songIds: number[], limit: number): Promise<string> {
    const words = await dbService.getFullWordList(songIds);
    const frequency = words.reduce((acc, item) => {
      acc[item.word] = (acc[item.word] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const sortedFrequency = Object.entries(frequency).sort((a, b) => b[1] - a[1]);
    
    return `Word Frequency (Top ${limit}):\n\n` + sortedFrequency.slice(0, limit).map(([word, count]) => `${word}: ${count}`).join('\n');
  }

  async getMostUsedWords(songIds: number[], limit: number): Promise<{ text: string; data: Array<{word: string, count: number, percentage: number}> }> {
    const words = await dbService.getFullWordList(songIds);
    const frequency = words.reduce((acc, item) => {
      acc[item.word] = (acc[item.word] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const totalWords = words.length;
    const sortedFrequency = Object.entries(frequency)
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit);
    
    const data = sortedFrequency.map(([word, count]) => ({
      word,
      count,
      percentage: (count / totalWords) * 100
    }));

    const text = `Most Used Words (Top ${limit}):\n\n` + 
      data.map(item => `${item.word}: ${item.count} occurrences (${item.percentage.toFixed(2)}%)`).join('\n');
    
    return { text, data };
  }

  async getWordsByLength(songIds: number[]): Promise<{ text: string; data: Array<{length: number, count: number, words: string[]}> }> {
    const words = await dbService.getFullWordList(songIds);
    const frequency = words.reduce((acc, item) => {
      acc[item.word] = (acc[item.word] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const lengthGroups: Record<number, { count: number, words: string[] }> = {};
    
    Object.entries(frequency).forEach(([word, count]) => {
      const length = word.length;
      if (!lengthGroups[length]) {
        lengthGroups[length] = { count: 0, words: [] };
      }
      lengthGroups[length].count += count;
      lengthGroups[length].words.push(`${word} (${count})`);
    });

    const data = Object.entries(lengthGroups)
      .map(([length, { count, words }]) => ({
        length: parseInt(length),
        count,
        words: words.sort((a, b) => {
          const aCount = parseInt(a.split('(')[1]?.split(')')[0] || '0');
          const bCount = parseInt(b.split('(')[1]?.split(')')[0] || '0');
          return bCount - aCount;
        })
      }))
      .sort((a, b) => a.length - b.length);

    const text = `Word Appearances by Length:\n\n` + 
      data.map(item => {
        const topWords = item.words.slice(0, 8);
        const remainingCount = item.words.length - 8;
        
        return `═══ Length ${item.length} ═══\n` +
               `Total occurrences: ${item.count}\n` +
               `Unique words: ${item.words.length}\n` +
               `Top words:\n` +
               topWords.map(word => `  • ${word}`).join('\n') +
               (remainingCount > 0 ? `\n  ... and ${remainingCount} more` : '');
      }).join('\n\n');

    return { text, data };
  }

  searchByMetadata(searchString: string, songs: Song[], limit: number): string {
    if (!searchString.trim()) {
      return "Please enter a string to search for in metadata.";
    }
    
    const searchLower = searchString.toLowerCase();
    const searchAsNumber = parseInt(searchString, 10);
    const matchingSongs = songs.filter(song => 
      song.title.toLowerCase().includes(searchLower) ||
      (song.artist && song.artist.toLowerCase().includes(searchLower)) ||
      (song.album && song.album.toLowerCase().includes(searchLower)) ||
      (song.release_year && song.release_year === searchAsNumber)
    );

    if (matchingSongs.length === 0) return `No songs found matching "${searchString}".`;

    return `Found ${matchingSongs.length} songs matching "${searchString}":\n\n` +
      matchingSongs.slice(0, limit).map(song => 
        `Title: ${song.title}\nArtist: ${song.artist || 'N/A'}\nAlbum: ${song.album || 'N/A'}\nYear: ${song.release_year || 'N/A'}\n---`
      ).join('\n');
  }

  async showWordIndex(word: string, songIds: number[], indexMode: 'structural' | 'word', limit: number): Promise<string> {
    if (!word.trim()) {
      return "Please enter a word to show in index.";
    }
    if (songIds.length === 0) {
      return "Please select at least one song.";
    }

    if (indexMode === 'structural') {
      const rows = await (dbService as any).getWordIndexStructural(word, songIds);
      if (rows.length === 0) return `No occurrences of word "${word}" found in selected songs.`;

      const songGroups: any = {};
      rows.forEach(({ song_id, paragraph_number, relative_line, word_pos_in_line, song_title }: any) => {
        if (!songGroups[song_id]) {
          songGroups[song_id] = { title: song_title, paragraphs: {} };
        }
        if (!songGroups[song_id].paragraphs[paragraph_number]) {
          songGroups[song_id].paragraphs[paragraph_number] = { lines: {} };
        }
        if (!songGroups[song_id].paragraphs[paragraph_number].lines[relative_line]) {
          songGroups[song_id].paragraphs[paragraph_number].lines[relative_line] = [];
        }
        songGroups[song_id].paragraphs[paragraph_number].lines[relative_line].push(word_pos_in_line);
      });

      let result = `Structural index for word "${word}" (${rows.length} total occurrences):\n\n`;
      Object.values(songGroups).slice(0, limit).forEach((group: any) => {
        result += `=== ${group.title} ===\n`;
        Object.entries(group.paragraphs).forEach(([paragraphNum, paragraph]: any[]) => {
          result += `  Paragraph ${paragraphNum}:\n`;
          Object.entries(paragraph.lines).forEach(([relativeLine, positions]) => {
            result += `    Line ${relativeLine}: word ${(positions as number[]).join(', ')}\n`;
          });
        });
        result += '\n';
      });
      return result;
    } else {
      const matches = await dbService.searchWordPositions(word, songIds);
      if (matches.length === 0) return `No occurrences of word "${word}" found in selected songs.`;
      const songGroups: Record<string, { title: string; relPositions: number[] }> = {};
      for (const { song_id, position, song_title } of matches) {
        const ctx = await (dbService as any).getWordContext(song_id, position, 0);
        if (!ctx) continue;
        if (!songGroups[song_id]) {
          songGroups[song_id] = { title: song_title, relPositions: [] } as any;
        }
        songGroups[song_id].relPositions.push(ctx.word_position_in_song);
      }
      let result = `Word index for word "${word}" (${matches.length} total occurrences):\n\n`;
      Object.values(songGroups).slice(0, limit).forEach(group => {
        const rel = group.relPositions.sort((a, b) => a - b);
        result += `=== ${group.title} ===\n`;
        result += `  Positions: ${rel.join(', ')}\n\n`;
      });
      return result;
    }
  }
}

export const concordanceService = new ConcordanceService();

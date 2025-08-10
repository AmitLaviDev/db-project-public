
// --- Types ---
export type Song = {
  id: number;
  title: string;
  artist: string | null;
  album: string | null;
  release_year: number | null;
  word_count?: number; 
};

export type Phrase = {
  id: number;
  text: string;
};

export type WordGroup = {
  id: number;
  name: string;
  items: string[];
}

export type WordOccurrence = {
  song_id: number;
  word_id: number;
  position: number;
  line_number: number;
  char_offset: number;
  word: string;
  title: string;
}

export type Lyric = {
  song_id: number;
  content: string;
}


import { SQLiteDBService } from './engine_sqlite';

export const dbService = new SQLiteDBService();

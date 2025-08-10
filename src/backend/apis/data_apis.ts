import { dbService, type Song, type Phrase, type WordGroup, type Lyric } from '@/db/index';

export class DataService {
  
  async init(): Promise<void> {
    await dbService.init();
  }

  isReady(): boolean {
    return dbService.isReady();
  }

  async getSongs(): Promise<Song[]> {
    return dbService.getSongs();
  }

  async addSong(song: Omit<Song, 'id' | 'word_count'>, lyricContent: string): Promise<void> {
    return dbService.addSong(song, lyricContent);
  }

  async deleteSong(songId: number): Promise<void> {
    return dbService.deleteSong(songId);
  }

  async getLyricsForSongs(songIds: number[]): Promise<Lyric[]> {
    return dbService.getLyricsForSongs(songIds);
  }

  async getPhrases(): Promise<Phrase[]> {
    return dbService.getPhrases();
  }

  async addPhrase(phraseText: string): Promise<void> {
    return dbService.addPhrase(phraseText);
  }

  async deletePhrase(phraseId: number): Promise<void> {
    return dbService.deletePhrase(phraseId);
  }

  async getGroups(): Promise<WordGroup[]> {
    return dbService.getGroups();
  }

  async addGroup(groupName: string): Promise<void> {
    return dbService.addGroup(groupName);
  }

  async deleteGroup(groupId: number): Promise<void> {
    return dbService.deleteGroup(groupId);
  }

  async addWordToGroup(groupId: number, wordText: string): Promise<void> {
    return dbService.addItemToGroup(groupId, wordText);
  }

  async removeWordFromGroup(groupId: number, wordText: string): Promise<void> {
    return dbService.deleteItemFromGroup(groupId, wordText);
  }

  async importData(data: any): Promise<void> {
    return dbService.importData(data);
  }

  async exportData(): Promise<any> {
    return dbService.exportData();
  }

  getDbService() {
    return dbService;
  }
}

export const dataService = new DataService();

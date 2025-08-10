import { dbService } from '@/db/index';

export class ImportExportService {

  private escapeXml(str: string): string {
    if (typeof str !== 'string') return String(str);
    return str.replace(/[<>&'"]/g, (c) => {
      switch (c) {
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '&': return '&amp;';
        case '\'': return '&apos;';
        case '"': return '&quot;';
        default: return c;
      }
    });
  }

  async exportDb(): Promise<void> {
    const data = await dbService.exportData();
    
    const toXml = (obj: any): string => {
      let xmlString = '<?xml version="1.0" encoding="UTF-8"?>\n<backup>\n';
      
      const serializeNode = (node: any, nodeName: string, indent: string) => {
        if (Array.isArray(node)) {
          xmlString += `${indent}<${nodeName}>\n`;
          node.forEach(item => {
            const singularName = nodeName.endsWith('s') ? nodeName.slice(0, -1) : nodeName + 'Item';
            serializeNode(item, singularName, indent + '  ');
          });
          xmlString += `${indent}</${nodeName}>\n`;
        } else if (typeof node === 'object' && node !== null) {
          xmlString += `${indent}<${nodeName}>\n`;
          for (const key in node) {
            if (Object.prototype.hasOwnProperty.call(node, key)) {
              if (key === 'items' && Array.isArray(node[key])) {
                node[key].forEach((item: string) => {
                  xmlString += `${indent}  <item>${this.escapeXml(item)}</item>\n`;
                });
              } else {
                serializeNode(node[key], key, indent + '  ');
              }
            }
          }
          xmlString += `${indent}</${nodeName}>\n`;
        } else {
          xmlString += `${indent}<${nodeName}>${this.escapeXml(String(node))}</${nodeName}>\n`;
        }
      };

      for (const key in obj) {
        if (obj.hasOwnProperty(key)) {
          serializeNode(obj[key], key, '  ');
        }
      }
      
      xmlString += '</backup>';
      return xmlString;
    };

    const xmlString = toXml(data);
    const blob = new Blob([xmlString], { type: 'application/xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'backup.xml';
    a.click();
    URL.revokeObjectURL(url);
  }

  importDb(file: File): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          if (typeof e.target?.result !== 'string') {
            return reject(new Error("File could not be read as text."));
          }
          
          const parser = new DOMParser();
          const xmlDoc = parser.parseFromString(e.target.result, "application/xml");
          const parseError = xmlDoc.querySelector('parsererror');
          if (parseError) {
            return reject(new Error(`XML Parse Error: ${parseError.textContent}`));
          }

          const data: any = {
            songs: [], phrases: [], wordGroups: [],
            words: [], wordOccurrences: [], phraseOccurrences: []
          };

          const getText = (elem: Element, tag: string): string | null => 
            elem.querySelector(tag)?.textContent || null;
            
          const getInt = (elem: Element, tag: string): number | null => {
            const text = getText(elem, tag);
            if (text === null || text.trim() === '' || text.toLowerCase() === 'null') return null;
            const num = parseInt(text, 10);
            return isNaN(num) ? null : num;
          };

          xmlDoc.querySelectorAll('song').forEach(el => {
            const id = getInt(el, 'id');
            if (id === null) return;
            data.songs.push({
              id: id,
              title: getText(el, 'title'),
              artist: getText(el, 'artist'),
              album: getText(el, 'album'),
              release_year: getInt(el, 'release_year'),
            });
          });
          
          
          xmlDoc.querySelectorAll('phrase').forEach(el => {
            const id = getInt(el, 'id');
            if (id === null) return;
            data.phrases.push({
              id: id,
              text: getText(el, 'text'),
            });
          });
          
          xmlDoc.querySelectorAll('wordGroup').forEach(el => {
            const id = getInt(el, 'id');
            if (id === null) return;
            const items: string[] = [];
            el.querySelectorAll('item').forEach(itemEl => {
              if (itemEl.textContent) items.push(itemEl.textContent);
            });
            data.wordGroups.push({
              id: id,
              name: getText(el, 'name'),
              items: items
            });
          });
          
          xmlDoc.querySelectorAll('word').forEach(el => {
            const id = getInt(el, 'id');
            const word = getText(el, 'word');
            if (id !== null && word !== null) {
              data.words.push({ id, word });
            }
          });

          xmlDoc.querySelectorAll('wordOccurrence').forEach(el => {
            const song_id = getInt(el, 'song_id');
            const word_id = getInt(el, 'word_id');
            const position = getInt(el, 'position');
            if (song_id === null || word_id === null || position === null) return;
            data.wordOccurrences.push({
              song_id: song_id,
              word_id: word_id,
              position: position,
              line_number: getInt(el, 'line_number'),
              char_offset: getInt(el, 'char_offset'),
              paragraph_number: getInt(el, 'paragraph_number'),
            });
          });

          xmlDoc.querySelectorAll('phraseOccurrence').forEach(el => {
            const song_id = getInt(el, 'song_id');
            const phrase_id = getInt(el, 'phrase_id');
            const position = getInt(el, 'position');
            if (song_id === null || phrase_id === null || position === null) return;
            data.phraseOccurrences.push({ song_id, phrase_id, position });
          });
          
          data.songIdCounter = getInt(xmlDoc.documentElement, 'songIdCounter') || 1;
          data.phraseIdCounter = getInt(xmlDoc.documentElement, 'phraseIdCounter') || 1;
          data.groupIdCounter = getInt(xmlDoc.documentElement, 'groupIdCounter') || 1;
          data.wordIdCounter = getInt(xmlDoc.documentElement, 'wordIdCounter') || 1;
          
          await dbService.importData(data);
          resolve();

        } catch (err) {
          reject(err);
        }
      };
      reader.onerror = (e) => reject(e);
      reader.readAsText(file);
    });
  }
}

export const importExportService = new ImportExportService();

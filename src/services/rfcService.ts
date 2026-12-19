import axios from 'axios';
import { JSDOM } from 'jsdom';

interface RfcMetadata {
  number: string;
  title: string;
  authors: string[];
  date: string;
  status: string;
  abstract: string;
  url: string;
}

interface RfcContent {
  metadata: RfcMetadata;
  sections: RfcSection[];
  fullText: string;
}

interface RfcSection {
  title: string;
  content: string;
  subsections?: RfcSection[];
}

interface TxtSectionBuilder {
  path: string;
  title: string;
  content: string[];
  subsections: TxtSectionBuilder[];
}

export class RfcService {
  private cache: Map<string, RfcContent> = new Map();
  private inFlightFetches: Map<string, Promise<RfcContent>> = new Map();

  formatRfc(rfc: RfcContent, format: unknown): RfcContent | RfcMetadata | RfcSection[] | string {
    switch (format) {
      case 'metadata':
        return rfc.metadata;
      case 'sections':
        return rfc.sections;
      case 'text':
        return rfc.fullText;
      default:
        return rfc;
    }
  }

  /**
   * Fetch an RFC document by its number
   * @param rfcNumber RFC number (e.g. '2616')
   * @returns The RFC content with parsed metadata and sections
   */
  async fetchRfc(rfcNumber: string): Promise<RfcContent> {
    if (!/^\d+$/.test(rfcNumber)) {
      throw new Error(`Invalid RFC number: ${rfcNumber}`);
    }

    // Check cache first
    if (this.cache.has(rfcNumber)) {
      return this.cache.get(rfcNumber)!;
    }

    const inFlightFetch = this.inFlightFetches.get(rfcNumber);
    if (inFlightFetch) return inFlightFetch;

    const fetchPromise = this.fetchRfcFromSources(rfcNumber);
    this.inFlightFetches.set(rfcNumber, fetchPromise);

    try {
      return await fetchPromise;
    } finally {
      if (this.inFlightFetches.get(rfcNumber) === fetchPromise) {
        this.inFlightFetches.delete(rfcNumber);
      }
    }
  }

  private async fetchRfcFromSources(rfcNumber: string): Promise<RfcContent> {
    // Fetch the RFC in both HTML and TXT formats
    const txtUrl = `https://www.rfc-editor.org/rfc/rfc${rfcNumber}.txt`;
    const htmlUrl = `https://www.rfc-editor.org/rfc/rfc${rfcNumber}.html`;

    try {
      // Try HTML first for better structure
      const htmlResponse = await axios.get(htmlUrl, { timeout: 15000 });
      const rfc = this.parseHtmlRfc(htmlResponse.data, rfcNumber, htmlUrl);
      this.cache.set(rfcNumber, rfc);
      return rfc;
    } catch (error) {
      try {
        // Fallback to TXT format
        console.error(`Failed to fetch HTML format for RFC ${rfcNumber}, trying TXT format`);
        const txtResponse = await axios.get(txtUrl, { timeout: 15000 });
        const rfc = this.parseTxtRfc(txtResponse.data, rfcNumber, txtUrl);
        this.cache.set(rfcNumber, rfc);
        return rfc;
      } catch (txtError) {
        const message = txtError instanceof Error ? txtError.message : String(txtError);
        throw new Error(`Failed to fetch RFC ${rfcNumber}: ${message}`);
      }
    }
  }

  /**
   * Search for RFCs by keyword
   * @param keyword Keyword to search for
   * @returns List of matching RFC metadata
   */
  async searchRfcs(keyword: string): Promise<RfcMetadata[]> {
    const query = keyword.trim();
    if (!query) {
      throw new Error('Search query must not be empty');
    }
      
    const searchUrl = `https://www.rfc-editor.org/search/rfc_search_detail.php?title=${encodeURIComponent(query)}&pubstatus%5B%5D=Any&pub_date_type=any`;
    const response = await axios.get(searchUrl, { timeout: 15000 });
    const dom = new JSDOM(response.data);
    const document = dom.window.document;
    const resultsTable = document.querySelector('table.gridtable');

    if (!resultsTable) {
      const pageText = document.body.textContent || '';
      if (/\b0\s+results?\b/i.test(pageText)) return [];
      throw new Error('RFC Editor search results table was not found');
    }

    const results: RfcMetadata[] = [];
    const rows = Array.from(resultsTable.querySelectorAll('tr'));
    const headerRow = rows.find(row => row.querySelector('th')) || rows[0];
    const headerCells = headerRow ? Array.from(headerRow.querySelectorAll('th, td')) : [];
    const columnIndex = (pattern: RegExp, fallback: number) => {
      const index = headerCells.findIndex(cell => pattern.test(cell.textContent || ''));
      return index >= 0 ? index : fallback;
    };
    const numberIndex = columnIndex(/\b(rfc|number|no\.?)\b/i, 0);
    const titleIndex = columnIndex(/\btitle\b/i, 2);
    const authorsIndex = columnIndex(/\bauthors?\b/i, 3);
    const dateIndex = columnIndex(/\b(date|published)\b/i, 4);
    const statusIndex = columnIndex(/\b(status|category)\b/i, 6);

    for (const row of rows) {
      if (row === headerRow) continue;
      const cells = row.querySelectorAll('td');
      if (cells.length === 0) continue;

      const numberCell = cells[numberIndex];
      const rfcLinkElement = numberCell?.querySelector('a')
        || row.querySelector('a[href*="rfc"]');
      const numberText = numberCell?.textContent || '';
      const href = rfcLinkElement?.getAttribute('href');
      const rfcMatch = numberText.match(/RFC\s*(\d+)/i)
        || numberText.match(/^\s*(\d+)\s*$/)
        || href?.match(/rfc(?:\/rfc)?(\d+)/i);
      const rfcNumber = rfcMatch?.[1];
      if (!rfcNumber) continue;

      const authorsText = cells[authorsIndex]?.textContent?.trim() || '';
      results.push({
        number: rfcNumber,
        title: cells[titleIndex]?.textContent?.trim() || '',
        authors: authorsText ? [authorsText] : [],
        date: cells[dateIndex]?.textContent?.trim() || '',
        status: cells[statusIndex]?.textContent?.trim() || '',
        abstract: '',
        url: href
          ? new URL(href, searchUrl).toString()
          : `https://www.rfc-editor.org/info/rfc${rfcNumber}`,
      });
    }

    if (results.length === 0 && !/\b0\s+results?\b/i.test(document.body.textContent || '')) {
      throw new Error('RFC Editor search page contained no recognizable results');
    }

    return results;
  }

  /**
   * Parse an RFC from HTML format
   */
  private parseHtmlRfc(html: string, rfcNumber: string, url: string): RfcContent {
    const dom = new JSDOM(html);
    const document = dom.window.document;
    
    // Extract metadata
    const title = document.querySelector('h1')?.textContent?.trim() || `RFC ${rfcNumber}`;
    
    // Extract authors
    const authorElements = document.querySelectorAll('.authors .author');
    const authors: string[] = [];
    for (const authorEl of authorElements) {
      const authorName = authorEl.textContent?.trim();
      if (authorName) authors.push(authorName);
    }
    
    // Extract date
    const dateElement = document.querySelector('.pubdate');
    const date = dateElement?.textContent?.trim() || '';
    
    // Extract abstract
    const abstractElement = document.querySelector('.abstract');
    const abstract = abstractElement?.textContent?.trim() || '';
    
    // Extract status
    const statusElement = document.querySelector('.status');
    const status = statusElement?.textContent?.trim() || '';
    
    // Extract content sections
    const sections: RfcContent['sections'] = [];
    const sectionElements = Array.from(document.querySelectorAll('section'))
      .filter(section => !section.parentElement?.closest('section'));
    
    for (const sectionEl of sectionElements) {
      const heading = sectionEl.querySelector(':scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6');
      const sectionTitle = heading?.textContent?.trim() || '';
      const contentElement = sectionEl.cloneNode(true) as Element;
      contentElement.querySelectorAll('section').forEach(subsection => subsection.remove());
      contentElement.querySelectorAll('h2, h3, h4, h5, h6').forEach(sectionHeading => sectionHeading.remove());
      const sectionContent = this.extractText(contentElement);
      
      // Check for subsections
      const subsectionElements = Array.from(sectionEl.querySelectorAll('section'))
        .filter(subsection => subsection.parentElement === sectionEl);
      const subsections: { title: string; content: string }[] = [];
      
      for (const subsectionEl of subsectionElements) {
        const subsectionHeading = subsectionEl.querySelector(':scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6');
        const subsectionTitle = subsectionHeading?.textContent?.trim() || '';
        const subsectionContentElement = subsectionEl.cloneNode(true) as Element;
        subsectionContentElement.querySelectorAll('section').forEach(nestedSection => nestedSection.remove());
        subsectionContentElement.querySelectorAll('h2, h3, h4, h5, h6').forEach(sectionHeading => sectionHeading.remove());
        const subsectionContent = this.extractText(subsectionContentElement);
        
        if (subsectionTitle) {
          subsections.push({
            title: subsectionTitle,
            content: subsectionContent
          });
        }
      }
      
      if (sectionTitle) {
        sections.push({
          title: sectionTitle,
          content: sectionContent,
          subsections: subsections.length > 0 ? subsections : undefined
        });
      }
    }
    
    const mainContent = document.querySelector('main, article') || document.body;
    mainContent.querySelectorAll('script, style, nav').forEach(element => element.remove());
    const fullText = this.extractText(mainContent);
    
    return {
      metadata: {
        number: rfcNumber,
        title,
        authors,
        date,
        status,
        abstract,
        url
      },
      sections,
      fullText
    };
  }

  private extractText(element: Element): string {
    const blockTags = new Set(['ADDRESS', 'ARTICLE', 'BLOCKQUOTE', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'P', 'PRE', 'SECTION', 'TABLE', 'TR']);

    const visit = (node: Node): string => {
      if (node.nodeType === node.TEXT_NODE) return node.textContent || '';
      if (node.nodeType !== node.ELEMENT_NODE) return '';

      const childElement = node as Element;
      if (childElement.tagName === 'BR') return '\n';
      const text = Array.from(node.childNodes, visit).join('');
      return blockTags.has(childElement.tagName) ? `\n${text}\n` : text;
    };

    return visit(element)
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Parse an RFC from TXT format
   */
  private parseTxtRfc(text: string, rfcNumber: string, url: string): RfcContent {
    // Basic metadata extraction from text
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    
    // Extract title - usually in the beginning, often following "Title:"
    let title = `RFC ${rfcNumber}`;
    const titleMatch = text.match(/(?:Title|Internet-Draft):\s*(.*?)(?:\r?\n\r?\n|\r?\n\s*\r?\n)/i);
    if (titleMatch && titleMatch[1]) {
      title = titleMatch[1].trim();
    }
    
    // Extract authors
    const authors: string[] = [];
    const authorSectionMatch = text.match(/(?:Author|Authors):\s*(.*?)(?:\r?\n\r?\n|\r?\n\s*\r?\n)/is);
    if (authorSectionMatch && authorSectionMatch[1]) {
      const authorLines = authorSectionMatch[1].split('\n');
      for (const line of authorLines) {
        const trimmedLine = line.trim();
        if (trimmedLine && !trimmedLine.startsWith('Authors:')) {
          authors.push(trimmedLine);
        }
      }
    }
    
    // Extract date
    let date = '';
    const dateMatch = text.match(/(?:Date|Published):\s*(.*?)(?:\r?\n)/i);
    if (dateMatch && dateMatch[1]) {
      date = dateMatch[1].trim();
    }
    
    // Extract status
    let status = '';
    const statusMatch = text.match(/(?:Status of this Memo|Category):\s*(.*?)(?:\r?\n\r?\n|\r?\n\s*\r?\n)/is);
    if (statusMatch && statusMatch[1]) {
      status = statusMatch[1].replace(/\n/g, ' ').trim();
    }
    
    // Extract abstract
    let abstract = '';
    const abstractMatch = text.match(/(?:Abstract)\s*(?:\r?\n)+\s*(.*?)(?:\r?\n\r?\n|\r?\n\s*\r?\n)/is);
    if (abstractMatch && abstractMatch[1]) {
      abstract = abstractMatch[1].replace(/\n/g, ' ').trim();
    }
    
    const sections: TxtSectionBuilder[] = [];
    const sectionStack: TxtSectionBuilder[] = [];
    const sectionRegex = /^\s*(\d+(?:\.\d+)*\.)\s+(.+?)\s*$/;
    let currentSection: TxtSectionBuilder | undefined;
    let inTableOfContents = false;

    for (const line of lines) {
      if (/^\s*(?:table of contents|contents)\s*$/i.test(line)) {
        inTableOfContents = true;
        currentSection = undefined;
        continue;
      }

      const sectionMatch = line.match(sectionRegex);
      if (!sectionMatch) {
        if (currentSection) currentSection.content.push(line);
        continue;
      }

      const [, number, heading] = sectionMatch;
      const isTableEntry = /\.{2,}|…{2,}/.test(line)
        || (inTableOfContents && /\s+\d{1,3}\s*$/.test(line));
      if (isTableEntry) continue;

      if (inTableOfContents) {
        if (number !== '1.') continue;
        inTableOfContents = false;
      }

      const path = number.slice(0, -1);
      const section: TxtSectionBuilder = {
        path,
        title: `${number} ${heading.trim()}`,
        content: [],
        subsections: [],
      };

      while (
        sectionStack.length > 0
        && !path.startsWith(`${sectionStack[sectionStack.length - 1].path}.`)
      ) {
        sectionStack.pop();
      }

      const parent = sectionStack[sectionStack.length - 1];
      if (parent) parent.subsections.push(section);
      else sections.push(section);

      sectionStack.push(section);
      currentSection = section;
    }

    const toRfcSection = (section: TxtSectionBuilder): RfcSection => ({
      title: section.title,
      content: section.content.join('\n').trim(),
      subsections: section.subsections.length > 0
        ? section.subsections.map(toRfcSection)
        : undefined,
    });
    
    return {
      metadata: {
        number: rfcNumber,
        title,
        authors,
        date,
        status,
        abstract,
        url
      },
      sections: sections.map(toRfcSection),
      fullText: text
    };
  }
}

export default new RfcService();

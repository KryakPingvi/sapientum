import type { PrintDocument } from '@sapientum/contracts/printing';
import type { Printer, PrintJob } from '../application/ports.js';
import { cutSheets } from '../domain/sheets.js';

export class BrowserPrinter implements Printer<PrintDocument> {
  print({ activity, cards, perPage }: PrintJob): PrintDocument {
    return { activity, pages: cutSheets(cards, perPage) };
  }
}

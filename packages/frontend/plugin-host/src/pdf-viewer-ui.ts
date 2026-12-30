import type { PDFConnection } from '../types/pdf';
import { registerPDF } from './pdf-viewers';
import { host } from './runtime';

export function connectPluginPDF(connection: PDFConnection) {
  return host && registerPDF(host, connection);
}

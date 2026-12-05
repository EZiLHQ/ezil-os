import entries from './catalog.json';
import { parseAppManifest } from './app-manifest';

export const appCatalog = entries.map(parseAppManifest);

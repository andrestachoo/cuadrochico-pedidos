import menuJson from '../data/menu.json';
import polotabMapJson from '../data/polotab-map.json';
import settingsJson from '../data/settings.json';
import teamCatalogJson from '../data/team-catalog.json';
import { PolotabMapSchema } from './polotab';
import { MenuSchema, SettingsSchema } from './schema';
import { TeamCatalogConfigSchema } from './teamCatalog';

export * from './api';
export * from './cancellation';
export * from './holidays';
export * from './inbox';
export * from './links';
export * from './orderLimits';
export * from './polotab';
export * from './pricing';
export * from './proof';
export * from './reminders';
export * from './schedule';
export * from './schema';
export * from './summary';
export * from './team';
export * from './teamCatalog';

/** Menú y configuración por defecto, validados al importarse: un JSON mal editado falla en build y en pruebas, no en producción. */
export const defaultMenu = MenuSchema.parse(menuJson);
export const defaultSettings = SettingsSchema.parse(settingsJson);
export const teamCatalogConfig = TeamCatalogConfigSchema.parse(teamCatalogJson);
export const polotabMap = PolotabMapSchema.parse(polotabMapJson);

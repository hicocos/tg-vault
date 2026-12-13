import { localeDefinition, normalizeLocale, type AppLocale } from './registry';

const intl = (locale?: string | null) => localeDefinition(locale).intlLocale;

const fileDates = new Map<string, { date: Intl.DateTimeFormat; relative: Intl.RelativeTimeFormat }>();

export function formatFileDate(value: string, locale: string) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return '';
  const language = intl(locale);
  let formats = fileDates.get(language);
  if (!formats) {
    formats = {
      date: new Intl.DateTimeFormat(language),
      relative: new Intl.RelativeTimeFormat(language, { numeric: 'auto', style: 'short' }),
    };
    fileDates.set(language, formats);
  }
  const minutes = Math.floor((Date.now() - timestamp) / 60_000);
  if (minutes < 1) return language === 'zh-CN' ? '刚刚' : formats.relative.format(0, 'second');
  if (minutes < 60) return formats.relative.format(-minutes, 'minute');
  if (minutes < 1440) return formats.relative.format(-Math.floor(minutes / 60), 'hour');
  if (minutes < 7 * 1440) return formats.relative.format(-Math.floor(minutes / 1440), 'day');
  return formats.date.format(timestamp);
}

export const formatInteger = (value: number, locale?: AppLocale | string) => new Intl.NumberFormat(intl(locale), { maximumFractionDigits: 0 }).format(value);
export const formatNumber = (value: number, locale?: AppLocale | string, options?: Intl.NumberFormatOptions) => new Intl.NumberFormat(intl(locale), options).format(value);
export const formatDateTime = (value: string | number | Date, locale?: AppLocale | string, options: Intl.DateTimeFormatOptions = {}) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(intl(locale), { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', timeZoneName:'short', hour12: false, ...options }).format(date);
};
export const formatDate = (value: string | number | Date, locale?: AppLocale | string, options: Intl.DateTimeFormatOptions = {}) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(intl(locale), { dateStyle: 'medium', ...options }).format(date);
};
export const formatBytes = (bytes?: number | null, locale?: AppLocale | string) => {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  const absolute = Math.abs(bytes);
  const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'] as const;
  if (absolute < 1000) return `${formatNumber(bytes, locale, { maximumFractionDigits: 0 })} B`;
  const exponent = Math.min(Math.floor(Math.log(absolute) / Math.log(1000)), units.length - 1);
  const value = bytes / (1000 ** exponent);
  return `${formatNumber(value, locale, { maximumFractionDigits: 1 })} ${units[exponent]}`;
};
export const formatDuration = (seconds?: number | null, locale?: AppLocale | string) => {
  if (seconds == null || !Number.isFinite(seconds)) return '';
  const language = normalizeLocale(locale);
  const rounded = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const rest = rounded % 60;
  const units = language === 'en'
    ? [[hours, hours === 1 ? 'hour' : 'hours'], [minutes, minutes === 1 ? 'minute' : 'minutes'], [rest, rest === 1 ? 'second' : 'seconds']] as const
    : language === 'ru'
      ? [[hours, 'ч'], [minutes, 'мин'], [rest, 'с']] as const
      : [[hours, '小时'], [minutes, '分钟'], [rest, '秒']] as const;
  const parts = units.filter(([value]) => value > 0).slice(0, 2).map(([value, unit]) => `${formatInteger(value, language)} ${unit}`);
  return parts.join(language === 'zh-CN' ? '' : ' ') || (language === 'en' ? '0 seconds' : language === 'ru' ? '0 с' : '0 秒');
};

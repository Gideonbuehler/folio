/**
 * Font names for Office documents. PDFs carry PostScript names such as
 * "ABCDEF+Arial-BoldMT"; Word and PowerPoint want family names such as
 * "Arial". The fonts Folio bundles for edited text (Liberation, Carlito,
 * Caladea, Noto) become the Office fonts they stand in for.
 */
import { classifyFont } from '../fonts';

const KNOWN: [RegExp, string][] = [
  [/^calibrilight/, 'Calibri Light'],
  [/^(calibri|carlito)/, 'Calibri'],
  [/^cambriamath/, 'Cambria Math'],
  [/^(cambria|caladea)/, 'Cambria'],
  [/^arialnarrow/, 'Arial Narrow'],
  [/^arialblack/, 'Arial Black'],
  [/^arialunicode/, 'Arial Unicode MS'],
  [/^(arial|helvetica|liberationsans|arimo|nimbussans)/, 'Arial'],
  [/^(timesnewroman|times|liberationserif|tinos|nimbusroman)/, 'Times New Roman'],
  [/^(couriernew|courier|liberationmono|cousine|nimbusmono)/, 'Courier New'],
  [/^notosanssymbols|^zapfdingbats|^dingbats/, 'Segoe UI Symbol'],
  [/^(notosans|dejavusans|opensans)(?!mono|cjk)/, 'Arial'],
  [/^(dejavuserif|notoserif)(?!cjk)/, 'Times New Roman'],
  [/^(dejavusansmono|notosansmono)/, 'Courier New'],
  [/^symbol(mt)?$/, 'Symbol'],
  [/^folioocr/, 'Calibri'],
];

/** Fonts that mean "some East Asian font"; the run then gets a script-specific Office font. */
const CJK = /^(droidsansfallback|notosanscjk|notoserifcjk|sourcehan|simsun|simhei|nsimsun|mingliu|pmingliu|msgothic|msmincho|mspgothic|yugothic|yumincho|meiryo|malgun|batang|gulim|dotum|hiragino|kozuka|heiti|songti|stsong|stheiti|adobesong|adobeming|adobemyungjo|adobegothic|hysm|hygo)/;

const STYLE_WORDS =
  /(bold|black|heavy|semibold|demibold|demi|medium|light|thin|extralight|ultralight|book|regular|roman|italic|oblique|condensed|cond|narrow|it|bd|bi)$/i;

/** "TimesNewRomanPS-BoldItalicMT" -> "Times New Roman PS". */
function familyPart(ps: string): string {
  let n = ps.replace(/^[A-Z]{6}\+/, '');
  n = n.split(/[-,]/)[0] ?? n;
  n = n.replace(/(PSMT|MT|PS|Std|LT)$/, '');
  // Style words glued to the family ("ArialBold", "GaramondItalic").
  for (let i = 0; i < 3; i++) {
    const m = n.match(STYLE_WORDS);
    if (!m || m.index === undefined || m.index < 3) break;
    n = n.slice(0, m.index);
  }
  return n
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .trim();
}

/** Names that say nothing about the font (generated resource names, Type 3 fonts). */
const MEANINGLESS = /^(f\d+|font\d*|t3font.*|tt\d+|c\d+_\d+|g_d\d+_f\d+|r\d+|unknown|)$/i;

export interface OfficeFont {
  name: string;
  bold: boolean;
  italic: boolean;
  /** East Asian font family in the PDF; the converters pick an Office font per script. */
  cjk: boolean;
}

/** Office font for a PDF font name, with the style its name implies. */
export function officeFont(psName: string, cssFamily?: string): OfficeFont {
  const raw = psName.replace(/^[A-Z]{6}\+/, '');
  const compact = raw.toLowerCase().replace(/[\s_,-]/g, '');
  const style = classifyFont(raw, cssFamily);
  const known = KNOWN.find(([re]) => re.test(compact));
  if (known) return { name: known[1], bold: style.bold, italic: style.italic, cjk: false };
  if (CJK.test(compact)) return { name: 'Arial', bold: style.bold, italic: style.italic, cjk: true };
  const family = familyPart(raw);
  if (!family || MEANINGLESS.test(family.replace(/\s/g, ''))) {
    const generic = style.font === 'serif' || style.font === 'caladea' ? 'Times New Roman' : style.font === 'mono' ? 'Courier New' : 'Arial';
    return { name: generic, bold: style.bold, italic: style.italic, cjk: false };
  }
  return { name: family, bold: style.bold, italic: style.italic, cjk: false };
}

const HAN = /[㐀-䶿一-鿿豈-﫿]/;
const KANA = /[぀-ヿㇰ-ㇿｦ-ﾟ]/;
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;

export type EastAsian = 'ja' | 'ko' | 'zh' | null;

/** Which East Asian language text is in, if any (kana means Japanese even with kanji). */
export function eastAsian(text: string): EastAsian {
  if (KANA.test(text)) return 'ja';
  if (HANGUL.test(text)) return 'ko';
  if (HAN.test(text)) return 'zh';
  return null;
}

/** Office fonts that ship with Windows and Mac Office for each East Asian language. */
export const EAST_ASIAN_FONT: Record<Exclude<EastAsian, null>, string> = {
  ja: 'Yu Gothic',
  ko: 'Malgun Gothic',
  zh: 'Microsoft YaHei',
};

const RTL = /[֐-ࣿיִ-﷿ﹰ-ﻼ]/;
const STRONG_LTR = /[A-Za-zÀ-ɏͰ-ϿЀ-ӿ]/;

/** True when most strongly directional characters are Hebrew or Arabic. */
export function isRtl(text: string): boolean {
  let r = 0;
  let l = 0;
  for (const ch of text) {
    if (RTL.test(ch)) r++;
    else if (STRONG_LTR.test(ch)) l++;
  }
  return r > l;
}

export const hasRtl = (text: string) => RTL.test(text);

import type { PronunciationEntry } from "../types/studio";

export interface NormalizationOptions {
  applyPronunciationDictionary: boolean;
  expandNumbersAndCurrency: boolean;
  expandAbbreviations: boolean;
  dictionary: PronunciationEntry[];
}

export interface NormalizationPreviewResult {
  originalText: string;
  normalizedText: string;
  changesApplied: string[];
}

const ENGLISH_ONES = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const ENGLISH_TENS = [
  "", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety",
];

function numberToSpokenEnglish(num: number): string {
  if (!Number.isFinite(num) || num < 0) return String(num);
  if (num < 20) return ENGLISH_ONES[Math.floor(num)];
  if (num < 100) {
    const t = Math.floor(num / 10);
    const o = Math.floor(num % 10);
    return o ? `${ENGLISH_TENS[t]} ${ENGLISH_ONES[o]}` : ENGLISH_TENS[t];
  }
  if (num < 1000) {
    const h = Math.floor(num / 100);
    const rem = Math.floor(num % 100);
    return rem ? `${ENGLISH_ONES[h]} hundred ${numberToSpokenEnglish(rem)}` : `${ENGLISH_ONES[h]} hundred`;
  }
  if (num < 100000) {
    const th = Math.floor(num / 1000);
    const rem = Math.floor(num % 1000);
    return rem ? `${numberToSpokenEnglish(th)} thousand ${numberToSpokenEnglish(rem)}` : `${numberToSpokenEnglish(th)} thousand`;
  }
  if (num < 10000000) {
    const lakh = Math.floor(num / 100000);
    const rem = Math.floor(num % 100000);
    const unit = lakh === 1 ? "lakh" : "lakhs";
    return rem ? `${numberToSpokenEnglish(lakh)} ${unit} ${numberToSpokenEnglish(rem)}` : `${numberToSpokenEnglish(lakh)} ${unit}`;
  }
  return String(num);
}

const DEVANAGARI_DIGITS: Record<string, string> = {
  "०": "0", "१": "1", "२": "2", "३": "3", "४": "4",
  "५": "5", "६": "6", "७": "7", "८": "8", "९": "9",
};

const HINGLISH_LATIN_TO_DEVANAGARI: Array<[RegExp, string]> = [
  [/\bbhai\b/gi, "भाई"],
  [/\byaar\b/gi, "यार"],
  [/\bsuno\b/gi, "सुनो"],
  [/\bdekho\b/gi, "देखो"],
  [/\barrey?\b/gi, "अरे"],
  [/\bsach\b/gi, "सच"],
  [/\bmein\b/gi, "में"],
  [/\bhai\b/gi, "है"],
  [/\bhain\b/gi, "हैं"],
  [/\bnahi\b/gi, "नहीं"],
  [/\baaj\b/gi, "आज"],
  [/\bkal\b/gi, "कल"],
  [/\bhum\b/gi, "हम"],
  [/\baap\b/gi, "आप"],
  [/\btum\b/gi, "तुम"],
  [/\bkyunki\b/gi, "क्योंकि"],
  [/\blekin\b/gi, "लेकिन"],
  [/\bmatlab\b/gi, "मतलब"],
  [/\bbilkul\b/gi, "बिल्कुल"],
  [/\bawaaz\b/gi, "आवाज़"],
  [/\bpehle\b/gi, "पहले"],
  [/\bphir\b/gi, "फिर"],
  [/\bkaro\b/gi, "करो"],
  [/\bruko\b/gi, "रुको"],
  [/\bsamajh\b/gi, "समझ"],
  [/\bcheez\b/gi, "चीज़"],
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function detectScriptProfile(text: string): {
  hasDevanagari: boolean;
  hasLatin: boolean;
  recommendedLangTag: "hi" | "en" | "hinglish";
} {
  const hasDevanagari = /[\u0900-\u097F]/.test(text);
  const hasLatin = /[A-Za-z]/.test(text);
  if (hasDevanagari && !hasLatin) {
    return { hasDevanagari, hasLatin, recommendedLangTag: "hi" };
  }
  if (hasDevanagari && hasLatin) {
    return { hasDevanagari, hasLatin, recommendedLangTag: "hinglish" };
  }
  const hinglishHint =
    /\b(bhai|yaar|arre|suno|dekho|kya|nahi|hai|hain|mein|aap|karo|ruko|bilkul|kyunki|lekin|samajh|awaaz)\b/i.test(
      text
    );
  return {
    hasDevanagari,
    hasLatin,
    recommendedLangTag: hinglishHint ? "hinglish" : "en",
  };
}

export function normalizeNarrationScript(
  inputText: string,
  options: NormalizationOptions
): NormalizationPreviewResult {
  let out = inputText;
  const changesApplied: string[] = [];

  // Normalize Devanagari digits if present
  if (/[\u0966-\u096F]/.test(out)) {
    out = out.replace(/[\u0966-\u096F]/g, (d) => DEVANAGARI_DIGITS[d] || d);
    changesApplied.push("Normalized Devanagari numerals for TTS parsing");
  }

  // Convert explicit pause markup [pause 400ms] into clean prosody breaks if needed
  out = out.replace(/\[pause\s+(\d+)\s*ms\]/gi, (_m, msStr) => {
    const ms = Number(msStr) || 350;
    return ms >= 600 ? "... " : ", ";
  });

  if (options.expandNumbersAndCurrency) {
    const before = out;
    // ₹1,250 or Rs. 1250 -> 1250 rupees
    out = out.replace(/(?:₹|Rs\.?\s*)(\d[\d,]*)/gi, (_m, numStr) => {
      const n = Number(String(numStr).replace(/,/g, ""));
      if (Number.isFinite(n) && n < 10000000) {
        return `${numberToSpokenEnglish(n)} rupees`;
      }
      return `${numStr} rupees`;
    });
    // 90% -> 90 percent
    out = out.replace(/(\d+(?:\.\d+)?)\s*%/g, "$1 percent");
    // Standalone whole numbers <= 999999
    out = out.replace(/\b(\d{1,6})\b/g, (numStr) => {
      const n = Number(numStr);
      if (Number.isFinite(n) && n >= 0 && n < 1000000) {
        return numberToSpokenEnglish(n);
      }
      return numStr;
    });
    if (out !== before) {
      changesApplied.push("Expanded numbers, currency (₹/Rs), and percentages (%)");
    }
  }

  if (options.expandAbbreviations) {
    const before = out;
    const abbrevs: Array<[RegExp, string]> = [
      [/\bMr\./g, "Mister"],
      [/\bMrs\./g, "Missus"],
      [/\bDr\./g, "Doctor"],
      [/\be\.g\./gi, "for example"],
      [/\bi\.e\./gi, "that is"],
      [/\betc\./gi, "etcetera"],
    ];
    for (const [re, rep] of abbrevs) {
      out = out.replace(re, rep);
    }
    if (out !== before) {
      changesApplied.push("Expanded common abbreviations");
    }
  }

  if (options.applyPronunciationDictionary && options.dictionary.length > 0) {
    const before = out;
    for (const entry of options.dictionary) {
      const term = entry.term.trim();
      const spoken = entry.spokenForm.trim();
      if (!term || !spoken) continue;
      const flags = entry.caseSensitive ? "g" : "gi";
      const re = new RegExp(`\\b${escapeRegex(term)}\\b`, flags);
      out = out.replace(re, spoken);
    }
    if (out !== before) {
      changesApplied.push("Applied custom Pronunciation Dictionary overrides");
    }
  }

  return {
    originalText: inputText,
    normalizedText: out,
    changesApplied,
  };
}

/**
 * Generates an explicit transliteration preview from common Romanized Hindi tokens to Devanagari.
 * NEVER applied automatically without user inspection & confirmation!
 */
export function buildExplicitTransliterationPreview(romanText: string): {
  previewText: string;
  replacedCount: number;
} {
  let next = romanText;
  let count = 0;
  for (const [re, dev] of HINGLISH_LATIN_TO_DEVANAGARI) {
    next = next.replace(re, () => {
      count++;
      return dev;
    });
  }
  return { previewText: next, replacedCount: count };
}

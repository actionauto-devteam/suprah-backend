import { normalizeSmsCommand } from './smsKeywords';

const COURTESY_PHRASES = new Set([
  'THANK YOU', 'THANK YOU SO MUCH', 'THANK YOU VERY MUCH', 'THANK YOU AGAIN', 'THANK YOU ANYWAY', 'THANKYOU',
  'THANKS', 'THANKS SO MUCH', 'THANKS AGAIN', 'THANKS ANYWAY', 'THANK U', 'THNX', 'THX', 'TY', 'TYSM', 'TYVM',
  'THANK YOU FOR YOUR HELP', 'THANKS FOR YOUR HELP', 'THANK YOU FOR THE HELP', 'THANKS FOR THE HELP',
  'THANK YOU FOR EVERYTHING', 'THANKS FOR EVERYTHING', 'THANK YOU FOR YOUR TIME', 'THANKS FOR YOUR TIME',
  'THANK YOU FOR REACHING OUT', 'THANKS FOR REACHING OUT', 'THANK YOU FOR LETTING ME KNOW', 'THANKS FOR LETTING ME KNOW',
  'THANK YOU FOR THE UPDATE', 'THANKS FOR THE UPDATE',
  'OK', 'OKAY', 'K', 'KK', 'OK THANKS', 'OK THANK YOU', 'OKAY THANKS', 'OKAY THANK YOU', 'OK TY', 'OK THX',
  'YOU TOO', 'SAME TO YOU', 'YOU AS WELL', "YOU'RE WELCOME", 'YOUR WELCOME', 'WELCOME',
  'HAVE A GOOD DAY', 'HAVE A GREAT DAY', 'HAVE A NICE DAY', 'HAVE A GOOD ONE', 'HAVE A GOOD NIGHT',
  'HAVE A GOOD WEEKEND', 'HAVE A GREAT WEEKEND',
  'APPRECIATE IT', 'I APPRECIATE IT', 'MUCH APPRECIATED', 'APPRECIATE YOU', 'I APPRECIATE YOU',
  'SOUNDS GOOD', 'GOT IT', 'WILL DO', 'PERFECT', 'GREAT', 'AWESOME', 'COOL', 'NICE',
  'NO PROBLEM', 'NO WORRIES', 'NP', 'ALL GOOD', 'BYE', 'GOODBYE', 'TAKE CARE', 'GOD BLESS',
  'GRACIAS', 'MUCHAS GRACIAS', 'OK GRACIAS', 'IGUALMENTE',
]);

const THANKS_OPENERS = ['THANK YOU', 'THANKS', 'THANK U', 'TY', 'THX'];
const POLITE_ADDRESS = new Set([
  'SIR', 'MAAM', 'MADAM', 'MISS', 'GUYS', 'ALL', 'EVERYONE', 'EVERYBODY', 'TEAM', 'YALL',
  'MAN', 'BRO', 'BUDDY', 'FRIEND', 'DUDE', 'BOSS', 'AMIGO', 'AMIGA',
]);
const QUOTED_REACTION = /^(liked|loved|emphasized|laughed at)\s+["“”][\s\S]*["“”]$/i;
const ATTACHMENT_REACTION = /^(liked|loved|emphasized|laughed at)\s+an?\s+(image|photo|picture|video|movie|attachment|message)$/i;
const EMOJI_REACTION = /^reacted\s+(\S{1,8})\s+to\s+["“][\s\S]*["”]$/iu;
const TAPBACK_TEXT = /^(liked|loved|emphasized|laughed at|disliked|questioned)\s+["“”][\s\S]*["“”]$/i;
const REACTED_TEXT = /^reacted\s+\S{1,16}\s+to\s+(?:["“”][\s\S]*["“”]|your message)$/iu;
const MAX_COURTESY_LENGTH = 60;
const EMOJI = /\p{Extended_Pictographic}/gu;
const EMOJI_PARTS = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]/gu;
const POSITIVE_EMOJI = new Set([
  '👍', '👌', '🙏', '🙌', '👏', '🤝', '✌', '👋', '💪', '✅', '✔', '💯', '🎉',
  '❤', '♥', '💙', '💚', '💛', '💜', '🧡', '🤍', '💕', '💖', '💗',
  '😊', '🙂', '😀', '😁', '😃', '😄', '☺', '😍', '🥰', '🤗', '😇', '😎',
]);
const ACCENTS = /\p{M}/gu;
const NON_ENGLISH_LETTER = /[^\P{L}A-Za-z]/u;

function emojiIn(text: string): string[] {
  return text.match(EMOJI) || [];
}

function onlyPositiveEmoji(text: string): boolean {
  return emojiIn(text).every((emoji) => POSITIVE_EMOJI.has(emoji));
}

function courtesyWords(body: string): string | null {
  const text = body.normalize('NFKC');
  if (text.length > MAX_COURTESY_LENGTH || /[?\d@]|https?:|www\./i.test(text)) return null;
  if (!onlyPositiveEmoji(text)) return null;
  const bare = text.replace(EMOJI_PARTS, ' ').normalize('NFKD').replace(ACCENTS, '');
  if (NON_ENGLISH_LETTER.test(bare)) return null;
  return normalizeSmsCommand(bare)
    .replace(/[^A-Z' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function addresseeOf(words: string): string | null {
  const opener = THANKS_OPENERS.find((candidate) => words.startsWith(`${candidate} `));
  if (!opener) return null;
  const rest = words.slice(opener.length + 1).split(' ');
  const name = rest.length === 1 ? rest[0].replace(/'/g, '') : '';
  return name.length > 1 ? name : null;
}

function firstNameKey(fullName: unknown): string {
  const first = String(fullName ?? '').trim().split(/\s+/)[0] || '';
  return first.normalize('NFKD').replace(ACCENTS, '').toUpperCase().replace(/[^A-Z]/g, '');
}

export function thanksAddressee(body: unknown): string | null {
  const text = String(body ?? '').trim();
  const words = text ? courtesyWords(text) : null;
  if (!words || COURTESY_PHRASES.has(words)) return null;
  const name = addresseeOf(words);
  return name && !POLITE_ADDRESS.has(name) ? name : null;
}

export function isReactionText(body: unknown): boolean {
  const text = String(body ?? '').trim();
  return TAPBACK_TEXT.test(text) || REACTED_TEXT.test(text);
}

export function isCourtesyReply(body: unknown, staffNames: Iterable<unknown> = []): boolean {
  const text = String(body ?? '').trim();
  if (!text) return false;
  if (QUOTED_REACTION.test(text) || ATTACHMENT_REACTION.test(text)) return true;
  const reaction = EMOJI_REACTION.exec(text);
  if (reaction) return emojiIn(reaction[1]).length > 0 && onlyPositiveEmoji(reaction[1]);
  const words = courtesyWords(text);
  if (words === null) return false;
  if (!words) return emojiIn(text.normalize('NFKC')).length > 0;
  if (COURTESY_PHRASES.has(words)) return true;
  const name = addresseeOf(words);
  if (!name) return false;
  if (POLITE_ADDRESS.has(name)) return true;
  for (const staffName of staffNames) {
    if (firstNameKey(staffName) === name) return true;
  }
  return false;
}

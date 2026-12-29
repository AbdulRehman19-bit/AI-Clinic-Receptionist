// Checks that a phone number or birth date came from the caller and not from the AI model's imagination.
const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const ORDINAL_UNITS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth']
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const NUMBERS = new Map<string, number>([
  ['oh', 0], ['o', 0], ['twentieth', 20], ['thirtieth', 30],
  ...UNITS.map((w, i) => [w, i] as [string, number]),
  ...ORDINAL_UNITS.map((w, i) => [w, i] as [string, number]).filter(([w]) => w),
  ...TENS.map((w, i) => [w, (i + 2) * 10] as [string, number]),
])

/** Every digit in what was said, in order: "June the fifth, nineteen ninety" is "51990". */
export function digitsIn(text: string): string {
  const out: string[] = []
  let repeat = 1
  let tens = false
  for (const w of text.toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, '$1').match(/[a-z]+|\d+/g) ?? []) {
    if (w === 'and') continue
    if (w === 'double' || w === 'triple') { repeat = w === 'double' ? 2 : 3; continue }
    const n = NUMBERS.get(w)
    const digits = /^\d+$/.test(w) ? w : n === undefined ? null : String(n)
    if (digits === null) {
      if (w === 'thousand' && out.at(-1) === '2') out[out.length - 1] = '2000'
      tens = false
      continue
    }
    if (tens && digits.length === 1 && digits !== '0') out[out.length - 1] = String(Number(out.at(-1)) + Number(digits))
    else if (out.at(-1) === '2000' && digits.length <= 2) out[out.length - 1] = String(2000 + Number(digits))
    else out.push(digits.repeat(repeat))
    tens = TENS.includes(w)
    repeat = 1
  }
  return out.join('')
}

export const saidPhone = (turns: string[], phone: string) => digitsIn(turns.join(' . ')).includes(phone.slice(-7))

/** The day and the last two digits of the year must both have been said. */
export function saidBirthDate(turns: string[], dob: string): boolean {
  const said = digitsIn(turns.join(' . '))
  return said.includes(dob.slice(2, 4)) && said.includes(String(Number(dob.slice(8, 10))))
}

/** At least one part of the name was said, or spelled out letter by letter. */
export function saidName(turns: string[], name: string): boolean {
  const said = turns.join(' ').toLowerCase()
  const words = new Set(said.match(/\p{L}+/gu) ?? [])
  const spelled = said.replace(/[^\p{L}]/gu, '')
  return name.toLowerCase().split(/[\s-]+/).some(w => w.length > 1 && (words.has(w) || (/(^|\s)\p{L}[\s,.-]+\p{L}[\s,.-]+\p{L}\b/u.test(said) && spelled.includes(w))))
}

// ---- Clear answers to simple questions. Anything less than certain returns null and goes to the AI model.

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const POLITE = /\b(sure|okay|ok|yes|yeah|so|um+|uh+|well|please|thanks|thank you|of course|it is|it's|its|that is|that's|is|my|the|a|and|number|phone|date|birth|born|birthday|was|i|of|on|in|you can reach me at)\b/g
const NOT_NAMES = new Set('yes no not what why who how when where can could do does is are was the it its a an for wait hold sorry hello hi hey my me you your i we he she they thanks thank please actually sure okay ok maybe never nothing any anything none nobody same just monday tuesday wednesday thursday friday saturday sunday today tomorrow doctor dr'.split(' '))
const numberWord = (w: string) => NUMBERS.has(w) || ['double', 'triple', 'thousand', 'hundred'].includes(w)
const leftOver = (t: string) => (t.toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, '$1').replace(POLITE, ' ').match(/[a-z']+/g) ?? []).filter(w => !numberWord(w))

export function readPhone(text: string): string | null {
  const digits = digitsIn(text)
  return !leftOver(text).length && digits.length >= 7 && digits.length <= 15 ? digits : null
}

export function readBirthDate(text: string): string | null {
  const rest = leftOver(text)
  const month = MONTHS.indexOf(rest[0]?.slice(0, 3) ?? '')
  if (rest.length !== 1 || month < 0 || !/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*$/.test(rest[0])) return null
  const m = /^(\d{1,2})((?:19|20)\d\d)$/.exec(digitsIn(text))
  return m ? `${m[2]}-${String(month + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}` : null
}

export function readName(text: string): string | null {
  const t = text.trim().replace(/[.!]+$/, '').replace(/^((yes|yeah|sure|okay|um|uh|hi)[,.]? )*((my|the|his|her|their) (full )?name is|it's|it is|this is|that's|i'm|i am) /i, '')
  const words = t.split(/\s+/)
  if (words.length < 2 || words.length > 4) return null
  return words.every(w => /^\p{Lu}[\p{L}'’-]*\.?$/u.test(w) && !NOT_NAMES.has(w.toLowerCase().replace(/\.$/, ''))) ? words.join(' ') : null
}

/** Any plain statement will do as a reason, unless it sounds like a question or a change of mind. */
export function readReason(text: string): string | null {
  const t = text.trim().replace(/[.!]+$/, '')
  const words = t.split(/\s+/).length
  if (t.includes('?') || words < 2 || words > 25 || /\b(actually|instead|wait|cancel|never ?mind|sorry|change|different|other|repeat|don't know|not sure|person|someone|human|what|why|how|can you|could you)\b/i.test(t)) return null
  return t
}

const YES = /\b(yes|yeah|yep|yup|correct|right|perfect|confirm|absolutely|definitely|sure|go ahead|book it|sounds good)\b/
export function saidYes(text: string): boolean {
  const t = text.toLowerCase().replace(/[^a-z' ]/g, ' ').replace(/\s+/g, ' ').trim()
  if (text.includes('?') || !YES.test(t)) return false
  return !t.replace(/\b(yes|yeah|yep|yup|correct|right|perfect|confirm|absolutely|definitely|sure|go ahead|book it|sounds good|please|thank you|thanks|that's|that is|that|it's|it is|it|is|all|great|good|fine|okay|ok|and|you can)\b/g, '').trim()
}

/** A name, phone number or birth date that stops partway, such as "March 14th" with no year. The caller is probably still going. */
export function isHalfAnswer(text: string, question: string): boolean {
  const rest = leftOver(text)
  const digits = digitsIn(text)
  if (/\b(birth|born)\b/i.test(question) && rest.length === 1 && MONTHS.includes(rest[0].slice(0, 3))) return !/(19|20)\d\d$/.test(digits)
  // "Laura..." when asked for the full name: the surname is probably coming.
  if (/\b(full|last|first and last) name\b[^?]*\?\s*$/i.test(question) && /^\p{Lu}[\p{L}'’-]+[.,]?$/u.test(text.trim()) && !NOT_NAMES.has(text.toLowerCase().replace(/[^\p{L}]/gu, ''))) return true
  return /\b(phone|number)\b/i.test(question) && !rest.length && digits.length > 0 && digits.length < 7
}

const FAREWELL = /\b(good ?bye|bye|bye-bye|thank you|thanks|cheers|that is all|that's all|that's it|that is it|nothing else|have a (good|nice|great) (day|one|evening|weekend)|you too|see you|take care|no|nope|okay|ok|great|perfect|alright|all right|so much|very much|then|for now|and|you|it)\b/g
/** Nothing but goodbyes and thanks. */
export function isFarewell(text: string): boolean {
  const t = text.toLowerCase().replace(/[’`]/g, "'").replace(/[^a-z' ]/g, ' ')
  return t.trim() !== '' && !text.includes('?') && !t.replace(FAREWELL, '').trim()
}
/** The caller is ending the call, and says nothing else. */
export const isGoodbye = (text: string) => isFarewell(text) && /\b(good ?bye|bye|that is all|that's all|that's it|nothing else)\b/i.test(text.replace(/[’`]/g, "'"))

const PROBLEMS: [RegExp, RegExp][] = [
  [/\b(my|our) (son|daughter|child|baby|kid|toddler|little (boy|girl))\b/i, /child|paed|pediat/i],
  [/\b(knees?|back pain|back hurts|shoulders?|elbows?|ankles?|wrists?|hips?|joints?|sprain(ed)?|fractures?)\b/i, /bone|joint|orthop/i],
  [/\b(rash(es)?|acne|moles?|eczema|skin)\b/i, /skin|derma/i],
]
/** The doctor for a problem the caller named, when it points to exactly one. */
export function doctorFor(text: string, doctors: { id: number; specialty: string }[]): number | undefined {
  if (/\b(any|another|different|other) (doctor|one)\b|\b(anyone|someone else)\b/i.test(text)) return undefined
  for (const [problem, specialty] of PROBLEMS) {
    if (!problem.test(text)) continue
    const found = doctors.filter(d => specialty.test(d.specialty))
    return found.length === 1 ? found[0].id : undefined
  }
}

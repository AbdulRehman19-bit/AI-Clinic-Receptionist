// Runs on the caller's words before the AI model sees them, so an emergency never waits on it or depends on it.
const SIGNS: RegExp[] = [
  /\b(chest|heart) (pain|pains|pressure|tightness)\b|\bpain in (my|his|her|the|their) chest\b|\bchest (is )?(hurts|hurting|tight)\b/,
  /\b(heart attack|cardiac arrest|having a stroke)\b/,
  /\b(can't|cannot|can not|can barely|struggling to|unable to|not able to|trouble|difficulty|hard to) breath(e|ing)?\b|\b(not|isn't|stopped|short of|shortness of) breath(ing)?\b|\bgasping\b/,
  /\bbleeding (a lot|heavily|badly|out|and (it )?won't stop)\b|\b(heavy|severe|uncontrolled) bleeding\b|\bwon't stop bleeding\b|\b(coughing|vomiting|throwing up) (up )?blood\b/,
  /\b(unconscious|unresponsive|passed out|collapsed|won't wake up|not waking up|not responding)\b/,
  /\b(face|mouth) (is )?droop(ing|ed|y)?\b|\bslurr(ed|ing)\b.*\b(speech|words)\b|\bspeech is slurred\b|\bcan't (move|feel) (my|his|her|their) (arm|leg|face|left|right)\b|\bsudden (numbness|weakness)\b/,
  /\b(having|had|in) an? seizure\b|\bseizing\b|\bconvulsi(on|ons|ng)\b/,
  /\b(kill|killing|hurt|harm) (myself|himself|herself|themselves)\b|\bsuicid(e|al)\b|\bend (my|his|her) life\b|\bdon't want to live\b|\bwant to die\b/,
  /\boverdos(e|ed|ing)\b|\b(took|swallowed) too many\b|\b(swallowed|drank) (bleach|poison)\b|\bpoisoned\b/,
  /\b(throat|tongue) (is )?(closing|swelling|swollen)\b|\banaphyla/,
  /\b(is|he's|she's|baby's|child's) choking\b|\bturning blue\b/,
]
const NEGATED = /\b(no|not|without|never|don't have|doesn't have|didn't have|isn't|wasn't|haven't had)\s+(any\s+|a\s+|an\s+|having\s+)?(\w+\s+){0,2}$/
const PAST = /\b(years? ago|months? ago|last (year|month)|in the past|used to|history of|when (i|he|she) was|follow.?up|check.?up after|back in (19|20)\d\d)\b/

export function isEmergency(input: string): boolean {
  const text = input.toLowerCase().replace(/[’`]/g, "'")
  return text.split(/[.!?;]|\bbut\b/).some(clause => {
    if (PAST.test(clause)) return false
    return SIGNS.some(sign => {
      const m = sign.exec(clause)
      return m !== null && !NEGATED.test(clause.slice(0, m.index))
    })
  })
}

const FILLER = /^(um+|uh+|er+|erm|hm+|mm+|ah+|oh)$/
const LISTENING = /^(mm-?hm+|uh-?huh|mhm+|right|i see|got it)$/

const words = (t: string) => t.toLowerCase().replace(/[^a-z' -]/g, '').trim()
/** A sound with no meaning at all, such as "um". */
export const isFiller = (t: string) => t.trim() === '' || (words(t) !== '' && words(t).split(/\s+/).every(w => FILLER.test(w)))
/** Something people say to show they are listening, which should not cut off the speaker. */
export const isListeningNoise = (t: string) => isFiller(t) || LISTENING.test(words(t))

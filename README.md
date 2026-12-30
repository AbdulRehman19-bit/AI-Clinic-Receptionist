# Clinic voice receptionist

A receptionist you call from the browser. It books, moves and cancels visits by voice, answers questions about the clinic, spots emergencies, and hands the call to a person. Staff get a dashboard with the schedule, recordings and messages.

It is a demo with an invented clinic and invented patients. Do not use it with real patient data.

## Start

You need Node 24 or newer.

1. `npm install`
2. `npm run dev`, which creates a `.env` file, then stop it with Ctrl+C
3. Add your keys to `.env`. The free tiers need no card.
   - `DEEPGRAM_API_KEY` from https://console.deepgram.com
   - `GROQ_API_KEY` from https://console.groq.com/keys
   - `GEMINI_API_KEY` from https://aistudio.google.com/apikey (used when Groq is slow or over its limit)
4. `npm run check` tests the keys and measures the delay
5. `npm run dev`, then open http://localhost:3000

The dashboard is at http://localhost:3000/staff. Its username and password are in `.env`. Headphones give the clearest calls, but are not required.

## How a turn works

```
microphone -> server -> Deepgram Flux (words, and when the caller has finished)
                     -> safety check in code
                     -> Groq, or Gemini if it is slow or over its limit
                     -> tools (calendar, patients, tasks) in code
                     -> Deepgram Aura (voice) -> speaker
```

What keeps the delay low:

- The AI starts drafting when the caller has probably finished. The draft is dropped if they carry on.
- The first phrase of the draft is turned into sound before we are sure the caller has finished.
- If a model is slow to start, a second one is asked and the first to answer is used.
- The first phrase is spoken before the rest of the answer exists.
- One speech connection stays open for the whole call.
- The database is in the same process, so lookups take about a millisecond.

Each reply's delay is measured and shown on the call page, in the transcript, and in Reports.

- Clear answers such as a name, a phone number, a birth date or "yes" are handled in code, without asking the AI.

Measured on real calls from one home connection, from the caller's last word to the first sound: about 0.8 to 1.8 seconds, usually 1.2. About 0.35 seconds of that is the voice service, and 0.4 to 0.8 is making sure the caller has finished. A server closer to the speech service would be faster.

## Noise, echo and pauses

- **Her own voice.** Without headphones, the receptionist's voice can leak into the microphone. Her own words are recognised and removed, so she does not interrupt herself.
- **Background talk.** A stray word only makes her pause. A clear word such as "stop", or a few words, makes her stop. Speech much quieter than the caller is ignored while she talks.
- **Pauses.** If a name, date or phone number stops partway, she waits for the rest.

`node test/sound-check.ts` measures this with real speech recognition: eleven calls at once with different accents, room noise, speaker echo, a television and interruptions.

## What the code guarantees

These do not depend on the AI model behaving:

- A phone number or birth date is used only if the caller said it. Details the AI makes up are ignored.
- A visit is booked, moved or cancelled only after the details were read out, the caller heard them, and the caller answered.
- A time cannot be booked twice. It is held while the caller decides.
- Existing visits, lab status and refills need a matching phone number and birth date, with three tries per call.
- Emergency phrases get a fixed response and alert staff before the AI model is asked. Phrase matching cannot catch everything, so the model can raise the same alarm.
- A draft reply never changes records.

## Limits

- English only.
- Texts are listed on the call page and in Messages. They are not sent.
- Google may use free-tier requests to improve its products. This is one reason not to use real patient data.
- Free tiers have daily limits. Groq allows about 100 requests a day for each model, and a call uses 5 to 15. When both AI services are used up, the receptionist says so and leaves a task for staff.
- The server listens on this computer only. Putting it online needs HTTPS, which browsers require for the microphone.

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Start for development |
| `npm run build` then `npm start` | Start the built version |
| `npm run check` | Test the keys and measure the delay |
| `npm test` | Run the tests. They need no keys |
| `node test/live-call.ts book` | Hold a real call with a computer voice as the caller (also `move`, `fees`, `questions`). Uses your free limits |
| `node test/sound-check.ts` | Test noise, echo, accents and interruptions with real speech. Uses a little speech credit, no AI requests |
| `npm run typecheck` | Check types |
| `npm run reset` | Clear demo data |
| `node test/fake-server.ts` | Run the app with stand-in services on port 3100 |

## Author

Built by [Abdul Rehman](https://portfolio-abdul-rehman.netlify.app), AI engineer and full-stack developer.

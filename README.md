# Clinic voice receptionist

A receptionist you call from the browser. It books, moves and cancels visits by voice, answers questions about the clinic, spots emergencies, and hands the call to a person. Staff get a dashboard with the schedule, recordings and messages.

It is a demo with an invented clinic and invented patients. Do not use it with real patient data.

## Start

You need Python 3.11 or newer. Node 24 is needed once, to build the pages.

1. Install, and build the pages:
   ```
   python -m venv .venv
   .venv\Scripts\activate          (on Mac and Linux: source .venv/bin/activate)
   pip install -r requirements.txt
   npm install
   npm run build
   ```
2. Copy `.env.example` to `.env` and add your keys. The free tiers need no card. Choose a `STAFF_PASSWORD` as well.
   - `DEEPGRAM_API_KEY` from https://console.deepgram.com
   - `GROQ_API_KEY` from https://console.groq.com/keys
   - `GEMINI_API_KEY` from https://aistudio.google.com/apikey (used when Groq is slow or over its limit)
3. `python -m scripts.check` tests the keys and measures the delay
4. `python -m server`, then open http://localhost:3000

The dashboard is at http://localhost:3000/staff. Its username and password are in `.env`. Headphones give the clearest calls, but are not required.

## What it is built with

- **Server:** Python with FastAPI, asyncio and SQLite. Every call, dashboard and booking runs in one process.
- **Pages:** React and TypeScript, because browsers need JavaScript for the microphone and the sound.

| File | What it does |
|---|---|
| `server/session.py` | One phone call: listening, answering, being interrupted, handing over |
| `server/speech.py` | Speech to text and text to speech |
| `server/saved_voice.py` | The greeting and other fixed sentences, kept as sound files |
| `server/llm.py` | Asks the AI models, and races them when one is slow |
| `server/tools.py` | What the AI may ask the code to do, and the rules it cannot break |
| `server/booking.py` | The calendar, waiting list and reminders |
| `server/safety.py`, `heard.py`, `echo.py` | Emergencies, exact answers, and ignoring her own voice |
| `server/api.py`, `app.py` | The staff dashboard's API and the web server |
| `src/` | The pages |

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
- Clear answers such as a name, a birth date or "yes" are handled in code, without asking the AI.

Each reply's delay is measured and shown on the call page, in the transcript, and in Reports.

Measured on spoken calls from one home connection, from the caller's last word to the first sound: usually about 1.2 seconds, and mostly between 0.8 and 2. About 0.3 seconds of that is the voice service, and 0.4 to 0.8 is making sure the caller has finished. The server itself adds about 0.02. A server closer to the speech service would be faster.

## Noise, echo and pauses

- **Her own voice.** Without headphones, the receptionist's voice can leak into the microphone. The server compares the rise and fall of the two sounds. Only if her voice really is in the microphone are her words removed, so a caller can repeat them: "yes, tomorrow at 2 PM".
- **Background talk.** A stray word only makes her pause. A clear word such as "stop", or a few words, makes her stop. Speech much quieter than the caller is ignored while she talks.
- **Pauses.** If a name or date stops partway, she waits for the rest.

## Keeping track of the caller

- **Phone numbers are typed.** One misheard digit makes a number useless, so the page opens a box for it. A number that was spoken is put in the box for the caller to check.
- **Details count in any order.** A name and birth date given in one sentence, or before they were asked for, are found in code and not asked for again.
- **The AI is reminded where a booking stands** in every turn: what is held, what is known and what is missing.

`python -m scripts.sound_check` measures this with real speech recognition: twelve calls at once with different accents, room noise, speaker echo, a television and interruptions.

## Weak connections

Her voice is streamed live, so lost data would leave the caller in silence. `server/speech.py` compares how much sound has arrived with how much has been played:

- **Slow:** the next replies, and calls in the next 10 minutes, use a compressed format that needs a third of the data.
- **Stalled for about 2 seconds:** the browser's own voice says the rest, from the phrase where the sound stopped. If that keeps happening, it takes over for the rest of the call. A browser without a voice shows a notice and leaves time to read the reply.
- **The greeting and four other fixed sentences,** including the emergency message, are saved in `data/voice`, so they never depend on the connection. They are made again when the clinic's details or the voice change.

This doesn't help with hearing the caller, whose speech has to reach the speech service too.

## What the code guarantees

These do not depend on the AI model behaving:

- A phone number is used only if the caller typed or confirmed it, and a birth date only if they said it. Details the AI makes up are ignored.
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
| `python -m server` | Start it |
| `python -m scripts.check` | Test the keys and measure the delay |
| `python -m scripts.live_call book` | Hold a real call with a computer voice as the caller (also `move`, `fees`, `questions`). Uses your free limits |
| `python -m scripts.sound_check` | Test noise, echo, accents and interruptions with real speech. Uses a little speech credit, no AI requests |
| `python -m scripts.demo` | Run the app with stand-in services on port 3100. Needs no keys |
| `python -m scripts.reset` | Clear demo data |

For development, also run `pip install -r requirements-dev.txt`:

| Command | What it does |
|---|---|
| `pytest` | Run the tests. They need no keys |
| `mypy` and `ruff check` | Check types and style |
| `npm run dev` | Work on the pages, with the server running as well |
| `npm run build` | Build the pages again |

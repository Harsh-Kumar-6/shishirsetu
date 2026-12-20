# ShishirSetu · शिशिर सेतु

**Bed, oxygen and ambulance coordination for a district's hospitals during the winter respiratory surge.**

Every winter, smog and cold fill North India's children's ICUs and chest wards. A sick child at a small hospital needs a
transfer. Usually the doctor phones hospital after hospital to find a free bed, and the bed is sometimes gone by the
time the ambulance arrives. ShishirSetu replaces those phone calls with one shared, live system:

1. A doctor describes the patient (typed or dictated). AI fills in the referral form, and safety rules check it.
2. The system ranks the hospitals that can actually take the patient: a free bed in the right ward, the right
   specialist on duty, a working ventilator, enough oxygen. Each ranking comes with its reasons.
3. It **holds a bed atomically**, so no other referral or walk-in can take it, and offers it to that hospital for 3
   minutes. On a decline or no answer, it moves on to the next hospital.
4. Once a hospital accepts, the nearest free ambulance is sent, with road ETAs that account for traffic.
5. The crew follows the trip on a phone app that also works offline. The doctor and crew write a clinical handover
   (ISBAR), and the receiving hospital confirms the patient arrived.
6. The district control room watches all of this live. It also gets alerts, a surge forecast from real air-quality and
   temperature data, and an AI assistant it can ask questions in plain English.

**Live demo:** https://main.d2ulc2vqwh7e9n.amplifyapp.com (the demo password is shared separately)

---

## Contents

- [Try it](#try-it)
- [Features](#features)
- [Architecture](#architecture)
- [How the key parts work](#how-the-key-parts-work)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Run the frontend locally](#run-the-frontend-locally)
- [Deploy your own copy](#deploy-your-own-copy)
- [Testing](#testing)
- [API](#api)
- [Security and privacy](#security-and-privacy)
- [Cost](#cost)
- [Limitations](#limitations)

---

## Try it

The demo district has 8 hospitals (A–H) and 10 ambulances. All accounts use the same demo password. Each browser tab keeps
its own login, so open three tabs side by side:

| Tab | Sign in as | What to do |
|---|---|---|
| 1 | `doctor.a` (Civil Hospital A) | **Refer a patient**. Type a note such as *"3 yr old girl, sats 86 on 4L, RR 54, grunting"* → **Fill from note** → check the form → **Refer here** |
| 2 | `desk.c` (District Hospital C) | The offer appears with a 3-minute countdown → **Accept** |
| 3 | `control` (district control room) | Watch the bed hold, the transfer line and the ambulance on the map. Try **Ask the board** and the what-if in **Winter surge outlook** |

Other accounts:

- `desk.a` … `desk.h`: one hospital desk per hospital.
- `doctor.b`: a second referring doctor.
- `crew.01` … `crew.10`: one per ambulance.

A transfer goes to the **nearest free** ambulance, not always unit 01. The referral shows which unit got it (for example
"Ambulance 09 · crew.09"), and the control board has an **Ambulances** table listing every unit's crew login and current
job.

---

## Features

### Referral and matching
- **Live capacity per hospital.** Beds per ward (ICU, PICU, HDU, general, isolation), specialists on duty, ventilators and
  other equipment, and hours of oxygen left. Each hospital desk updates its own numbers.
- **Explainable matching.** First, hard filters: a free bed in the needed ward, the needed specialist on duty, working
  equipment, and more than 4 h of oxygen. Then a weighted score with a reason for each hospital, for example "12 min by
  road · 2 PICU free · paediatrics on duty". The score weighs road time, spare beds, the specialist, the 6-hour load
  forecast, how fast the hospital usually answers, and oxygen. **Critical (P1) patients weigh travel time more.**
- **Road ETAs for the shortlist.** Ranking first uses a fast straight-line estimate. The top 5 hospitals are then
  re-ranked by real driving time from Amazon Location Service.
- **Atomic bed hold.** A referral holds a bed in one DynamoDB transaction, so two referrals can never get the same bed. See
  [below](#the-bed-hold-no-double-booking).
- **Offer, decline, timeout and escalation.** The receiving hospital has 3 minutes to accept. On a decline or timeout, the
  held bed is released and the next hospital gets the offer. If no hospital can take the patient, the referral is
  escalated to the control room and retried every minute.
- **Cancel with a reason**, at any stage: the bed is released, the workflow stops, and the ambulance is freed. Reasons
  include patient stabilised, family declined, transferred elsewhere and created in error. The reason is shown to
  everyone involved, including the crew.

### Ambulances and handover
- **Dispatch.** The nearest free ambulance is assigned atomically. Advanced life support (ALS) units are preferred for P1
  patients if they are no more than 3 km further away.
- **Crew app.** Phone layout with one big button for each step: *Patient on board → Leaving → Arrived*. It shows ETAs
  and a Google Maps directions link, and can share the phone's GPS to keep ETAs accurate.
- **Works offline.** The crew app can be installed as an app (PWA). Steps pressed with no network are saved on the phone
  and sent when the connection is back. The server records when each button was actually pressed.
- **Clinical handover (ISBAR).** The referring doctor fills in Situation, Background, Assessment, Recommendation and the
  medicines given before transfer. During the trip, the crew adds medicines, oxygen, vitals and notes. The receiving desk
  sees one printable handover sheet that updates live.
- **Walk-in takes a held bed.** A hospital desk can admit a walk-in into a bed that is already held for an incoming
  patient. The system reroutes the incoming patient who is furthest from arriving (never one who has already arrived)
  to another hospital. That patient **keeps the same ambulance**.

### Control room
- **Live board.** Every screen updates within about 2 seconds through push (WebSockets), with polling as a fallback.
- **Map** of hospitals, transfers and ambulances.
- **Alerts:** referral escalated, oxygen under 4 h, ICU/PICU over 85 % across the district, no free ambulance, walk-in
  reroute, and watchdog alerts. They appear on the board and can also go out by email (Amazon SNS).
- **Watchdog,** every minute: flags transfers that have gone quiet too long (late pickup, overdue arrival, handover not
  confirmed), first amber, then red.
- **Winter surge forecast,** every hour: live PM2.5 converted to India's CPCB AQI, plus the overnight minimum
  temperature, gives a respiratory-load multiplier. The forecast projects every ward now, in 6 h and in 24 h. The matcher
  steers patients away from hospitals that are about to fill up. A **what-if** mode (for example AQI 450, 6 °C) shows
  what a bad night would do.
- **"Ask the board" assistant.** Plain-English questions such as *"Where can a ventilated child from A go within 30
  minutes?"* are answered from live data by an AI with read-only tools, and the hospitals it mentions are highlighted
  on the map.

### AI triage, with safety rules
A free-text or dictated note is turned into a structured referral (ward, priority, equipment, specialist, vitals) by
Amazon Nova on Bedrock. Fixed rules then check the AI's output:
- Vitals (SpO₂, respiratory rate, age) are read directly from the note's text as well.
- The ward must fit the patient's age: children go to PICU, not ICU.
- Danger signs (for example SpO₂ under 90 %, or very fast breathing for the age) force an ICU/PICU bed.
- **The rules can raise priority, never lower it.** A note that tries to trick the model into a lower priority does not
  work.

The doctor always reviews the filled form before sending.

---

## Architecture

```mermaid
flowchart LR
  subgraph Users
    D[Doctor]
    H[Hospital desk]
    C[Ambulance crew<br/>PWA, works offline]
    R[Control room]
  end

  subgraph Web["AWS Amplify Hosting"]
    UI[React app]
  end

  D & H & C & R --> UI
  UI -- sign in --> COG[Amazon Cognito<br/>user pool + role groups]
  UI -- JWT --> API[API Gateway<br/>HTTP API]

  API --> L[Lambda functions<br/>TypeScript]
  L -- every request --> AVP[Verified Permissions<br/>Cedar policies]
  L <--> DB[(DynamoDB<br/>single table)]
  L -- start / signal --> SF[Step Functions<br/>referral workflow]
  SF --> L
  L --> BR[Bedrock<br/>Amazon Nova 2 Lite]
  L --> LOC[Location Service<br/>road routes]

  DB -- Streams --> PIPE[EventBridge Pipes<br/>filter]
  PIPE --> BUS[EventBridge bus]
  BUS --> BC[broadcast Lambda] --> EV[AppSync Events<br/>WebSocket]
  EV -- live updates --> UI
  BUS --> AR[alert rules Lambda] --> SNS[SNS email]

  SCH[EventBridge Scheduler] -- every 1 min --> WD[watchdog]
  SCH -- every 1 h --> FC[surge forecast] --> OM[Open-Meteo<br/>PM2.5 + temperature]
  WD & FC --> DB
```

**Request path.** The browser signs in with Cognito and calls the HTTP API with the ID token. API Gateway checks the
token. Each Lambda then asks Amazon Verified Permissions whether this user's role may perform this action on this
resource.

**Live path.** Every change to the table flows through DynamoDB Streams → EventBridge Pipes (which drops uninteresting
rows) → an EventBridge bus → a broadcast Lambda → AppSync Events. Each browser subscribes to its district's channel,
and on a signal it refetches only the data that changed.

**The referral workflow** is a Step Functions state machine:

```mermaid
stateDiagram-v2
  [*] --> Match
  Match --> Hold: hospital found
  Match --> Escalate: nobody can take the patient
  Hold --> Offer: bed held atomically
  Offer --> Confirmed: desk accepts
  Offer --> Match: decline or 3-min timeout (bed released)
  Escalate --> Match: retry every minute
  Confirmed --> Dispatch: nearest free ambulance
  Dispatch --> Dispatch: no unit free, retry every 30 s
  Dispatch --> [*]: crew takes over (picked up, in transit, arrived, handed over)
```

The offer step uses a Step Functions task token. The workflow pauses until the hospital desk presses Accept or Decline,
which resumes it, or until the timeout fires.

---

## How the key parts work

### The bed hold: no double booking
Each hospital ward has a counter row with `total`, `occupied`, `held` and `available`. Holding a bed is **one DynamoDB
transaction** that:

1. decrements `available` and increments `held`, only if `available > 0` and the row's version hasn't changed;
2. creates the hold record for the referral, only if one doesn't already exist;
3. moves the referral to its next state, only if it's still in the expected state;
4. writes an event to the referral's history.

Either all four happen or none do. The invariant `total = occupied + held + available` always holds. The race test
fires **500 referrals at the same moment for 1 free bed: exactly 1 wins, 0 double bookings.**

### Data model
One DynamoDB table (`PK`, `SK`) with two indexes:

| Item | Key | Notes |
|---|---|---|
| Hospital | `HOSP#<id>` / `META` | name, location, oxygen hours, average answer time |
| Ward capacity | `HOSP#<id>` / `CAP#<ward>` | the hold counters above |
| Specialists, equipment | `HOSP#<id>` / `DEPT#…`, `EQUIP#…` | on duty / working |
| Referral | `REF#<id>` / `META` | state, patient, needs, destination, ambulance, ETAs, cancel reason |
| Referral history | `REF#<id>` / `EVT#<time>` | every state change, who made it and why |
| Handover | `REF#<id>` / `ISBAR` | ISBAR fields, medicines given, en-route log |
| Bed hold | `HOLD#<refId>` | expires automatically (TTL) |
| Ambulance | `AMB#<id>` | status, position, current job |
| Alerts, forecast | `ALERT#…`, `FCST#<district>` | |

`GSI1` lists things per district (hospitals, the referral board, alerts). `GSI2` is a sparse index that only contains
**free** ambulances, so finding the nearest free unit is one query.

### Permissions
Four roles, as Cognito groups: **Doctor**, **HospitalDesk**, **Crew** and **ControlRoom**. Desk and doctor users also
carry their hospital (`custom:hospitalId`). The rules are written as six **Cedar** policies in Amazon Verified
Permissions. For example, a desk may only update its own hospital's capacity and only answer offers made to its
hospital, and a crew may only update its own ambulance's job. The same rules are also kept in code
(`backend/src/lib/authz.ts`). It is used to cross-check Verified Permissions, logs any disagreement, and is the fallback
if the service is unreachable. `npm run avp-check` compares the two on 720 combinations.

### Surge forecast
The forecast is a **transparent rule-based model**, not a trained one, because there is no admissions history to train
on:

```
AQI   = CPCB AQI from live PM2.5 (Open-Meteo)
risk  = 1 + 0.0015 × max(0, AQI − 100) + 0.04 × max(0, 12 − night minimum °C)     (capped at 2.5)
```

Each ward's expected admissions over the next 6 h and 24 h are scaled by `risk` and compared with its free beds. Wards
projected to be nearly full lower that hospital's matching score, so new patients go elsewhere first.

---

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | React 19, Vite, Tailwind CSS 4, TypeScript; installable PWA with an offline outbox |
| Backend | TypeScript on AWS Lambda (Node.js 22, arm64), bundled with esbuild, deployed with AWS SAM |
| Auth | Amazon Cognito (sign-in, role groups) and Amazon Verified Permissions (Cedar) |
| API | Amazon API Gateway HTTP API with a JWT authorizer |
| Data | Amazon DynamoDB (single table, 2 indexes, Streams, TTL) |
| Workflow | AWS Step Functions; Amazon EventBridge Scheduler (watchdog every minute, forecast every hour) |
| Live updates | DynamoDB Streams → EventBridge Pipes → EventBridge → AWS AppSync Events (WebSocket) |
| AI | Amazon Bedrock, Amazon Nova 2 Lite (triage and the control-room assistant) |
| Maps and routes | Amazon Location Service (road routes with traffic) |
| Alerts | Amazon SNS (email) |
| Air quality and weather | Open-Meteo (free, no API key) |
| Hosting | AWS Amplify Hosting |

All infrastructure is defined in one file, [`backend/template.yaml`](backend/template.yaml). Nothing is created by
hand in the console.

---

## Repository layout

```
backend/
  template.yaml          all AWS infrastructure (SAM)
  src/handlers/          one Lambda per area: hospitals, matcher, referrals, allocator (hold/accept/decline/
                         cancel/handover), saga steps, crew, triage, copilot, alerts, watchdog, forecast, broadcast
  src/lib/               the logic: holds, matcher (+ road re-ranking), ambulances, routes, surge model,
                         triage rules, copilot tools, ISBAR, permissions
  src/shared/            types and request schemas (zod), shared with the frontend
  scripts/               seed, smoke test, race test, evaluations, web deploy
  test/                  unit tests (vitest)
frontend/
  src/views/             Login, Refer (doctor), Desk (hospital), Crew (ambulance), Control (district)
  src/components/        UI kit, ISBAR handover sheet
  src/lib/               auth, API client, live updates, offline outbox
  public/                service worker, PWA manifest
  DESIGN.md              the visual design system
```

---

## Run the frontend locally

You need **Node.js 22+**. This uses the already-deployed backend, so you don't need an AWS account.

```bash
git clone https://github.com/Harsh-Kumar-6/shishirsetu.git
cd shishirsetu/frontend
cp .env.example .env.local     # then fill in the values (ask a maintainer, or see "Deploy" below)
npm install
npm run dev                    # http://localhost:5173
```

`.env.local` holds the API URL, the Cognito user pool and client IDs, and the AppSync Events endpoints. These are not
secrets (every visitor's browser receives them), but they are kept out of git. Note that a local copy works on the
**same live data** as the public site.

---

## Deploy your own copy

You need Node.js 22+, the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), the
[AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html),
and an AWS account with access to **Amazon Nova 2 Lite** in Amazon Bedrock. The template uses `us-east-1`.

```bash
aws login                          # or aws configure / AWS SSO

cd backend
npm install
npm test                           # unit tests, no AWS needed
npm run deploy                     # sam build && sam deploy: creates every resource
npm run seed                       # demo district: 8 hospitals, 10 ambulances, all demo logins
npm run deploy:web                 # builds the frontend against your stack and publishes it to Amplify
```

- **The first `npm run seed`** generates a random demo password and saves it in `backend/.env` (gitignored). To choose
  your own, set `SEED_PASSWORD=...` in that file before seeding.
- **`npm run seed` resets the district**: it clears referrals, alerts and holds and resets every bed. Everyone using the
  same stack sees the reset.
- **To develop the frontend locally against your stack**, copy the `VITE_*` values that `deploy:web` wrote into
  `frontend/.env.production.local` into `frontend/.env.local`. You can also read them from
  `aws cloudformation describe-stacks --stack-name shishirsetu --query "Stacks[0].Outputs"`.
- **Optional parameters** (`sam deploy --parameter-overrides …`):

| Parameter | Default | Meaning |
|---|---|---|
| `AlertEmail` | empty | email address for alert notifications (confirm the AWS email you receive) |
| `OfferSeconds` | `180` | how long a hospital has to answer an offer |
| `District` | `north` | district id used for channels and lists |
| `WatchdogEnabled` | `true` | turn the 1-minute watchdog off to save cost when idle |

To remove everything: `sam delete --stack-name shishirsetu`.

---

## Testing

All commands run from `backend/`.

| Command | What it checks | Result |
|---|---|---|
| `npm test` | unit tests: matcher, permission rules, triage safety rules, reroute policy, surge model, ISBAR | 55 / 55 pass |
| `npm run typecheck` | TypeScript, no emit | clean |
| `npm run smoke` | end to end on the deployed stack: refer → hold → accept → dispatch → crew steps → handover, decline cascade, timeout, escalation, cancel, walk-in reroute, alerts, permissions | 38 / 38 checks |
| `npm run race -- --racers 500 --beds 1` | 500 simultaneous referrals for 1 bed | 1 winner, 0 double bookings |
| `npm run triage-eval` | 10 clinical notes, including a prompt-injection attempt | never under-triaged 10 / 10; SpO₂ read 10 / 10 |
| `npm run copilot-eval` | 6 control-room questions | 6 / 6 correct |
| `npm run avp-check` | Cedar policies vs. the in-code rules, 720 combinations | 720 / 720 agree |
| `npm run live-check` | push latency from a table change to a browser | about 2 s |
| `npm run drive` | moves an ambulance along its route, for demos | n/a |

`smoke`, `race`, the evals and `seed` use the deployed stack and need AWS credentials. `race` and `seed` change shared
data.

---

## API

All routes need a Cognito ID token (`Authorization: Bearer …`). Verified Permissions decides who may call what.

"Referring staff" means the doctor or desk of the hospital the patient is leaving. The control room may call every route.

| Method & path | Who | Purpose |
|---|---|---|
| `GET /hospitals`, `GET /hospitals/{id}` | everyone | hospitals with live capacity |
| `POST /hospitals/{id}/capacity`, `/resources` | that hospital's desk | update beds, specialists, equipment, oxygen |
| `POST /match`, `POST /triage` | doctors, desks | ranked hospitals for a patient; AI note → structured referral |
| `POST /referrals`, `GET /referrals`, `GET /referrals/{id}` | doctors, desks (their own hospital's referrals) | create, list and view referrals |
| `POST /referrals/{id}/hold`, `/skip`, `/cancel`, `/isbar` | referring staff | hold a chosen hospital, skip to the next, cancel with a reason, save the clinical handover |
| `POST /referrals/{id}/accept`, `/decline`, `/handover` | the receiving hospital's desk | answer an offer; confirm the patient arrived |
| `GET /ambulances` | everyone | fleet status |
| `GET /crew/me`, `POST /crew/status`, `/location`, `/isbar` | crew | own job, trip steps, GPS, en-route notes |
| `GET /alerts`, `GET /forecast` | everyone | alert feed, surge forecast |
| `POST /alerts/{id}/ack`, `POST /forecast/run`, `POST /copilot` | control room only | acknowledge an alert, run a forecast or what-if, ask the board |

Request bodies are validated with the zod schemas in `backend/src/shared/schemas.ts`.

---

## Security and privacy

- **No secrets in the repo.** `.env*` files are gitignored (only `.env.example` templates are committed). The demo
  password is generated on first seed and stored locally.
- **Every API call is authenticated** with Cognito JWTs **and authorized** per action and resource by Cedar policies;
  control-room-only routes also check the role directly.
- **The AI assistant is read-only.** Its tools can only read data, never change a referral or capacity.
- **AI triage is advisory.** Rules can only raise priority, and a doctor confirms every referral.
- **The demo uses invented hospitals and patients.** A real deployment would need patient-data protection under
  India's DPDP Act, audit retention and clinical sign-off.

---

## Cost

The whole system is serverless and pay-per-use, so it costs nothing while idle except the scheduled watchdog and
forecast runs, which cost fractions of a cent. Building and testing it cost about **US$0.35** in total. One AI triage
costs about $0.001, and one assistant question about $0.0013.

---

## Limitations

- **The demo district is synthetic:** 8 made-up hospitals around North Delhi. Real use would need integration with
  hospital bed-management systems or a desk that keeps numbers current.
- **The surge forecast is a rule-based estimate,** not trained on admissions data. It is labelled as such on screen.
- **Alerts go by email, not SMS.** Sending SMS to Indian numbers requires DLT registration.
- **One region and one district per deployment.** The data model is keyed by district, so more districts mean more
  channels and seed data, not a redesign.

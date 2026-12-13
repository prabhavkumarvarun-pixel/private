# Weekly Supply List for the Restaurant

Staff pick what the restaurant needs for next week on their phone. The owner gets **one combined shopping list** automatically: no more collecting lists by hand.

## How it works

**Staff** (open the link on any phone, no app or account needed)
1. Type their name once. The phone remembers it.
2. Tap **+ / −** next to items (searchable, grouped by category). They can add a note per item ("Amul brand", "large size") or add something that's not on the list.
3. Press **Send list**. They can change and re-send it any time; the new list replaces their old one.
4. Next week, **"Same as my last list"** fills in last week's order in one tap, so they only adjust it.

**Owner** (`/admin`, protected by a PIN)
- **Shopping list:** every item added up across all staff (e.g. *Onions: 7 kg, Ravi (4), Anna (3)*), sorted by category, plus notes from staff.
- Tick items off as you buy them. **Print** it, **copy** it as text, **send it on WhatsApp** to your supplier, or **download** it for Excel.
- **Who sent lists:** see who has and hasn't sent a list; delete a wrong one.
- **Manage items:** add, rename, re-categorise or remove the items staff can choose from. It comes with ~60 common restaurant items to start.
- **Staff link:** copy or WhatsApp the link to your team.
- Pick any past week to see what was ordered.

Lists are always for **next week** (the week starting next Monday).

## Run it

Needs [Node.js](https://nodejs.org) 18 or newer. There is nothing to install.

```bash
ADMIN_PIN=your-secret-pin npm start
```

Then open http://localhost:3000 (staff) and http://localhost:3000/admin (owner).

| Setting      | What it does                                                  | Default  |
|--------------|---------------------------------------------------------------|----------|
| `ADMIN_PIN`  | PIN for the owner page. **Change it.**                        | `1234`   |
| `STAFF_CODE` | Optional code staff must enter to send a list                  | none     |
| `PORT`       | Port to listen on                                             | `3000`   |
| `DATA_DIR`   | Folder where everything is saved (`data.json`)                | `./data` |

All data lives in one file, `data/data.json`. Back up that file and you've backed up everything.

## Putting it online so staff can reach it

Staff need to reach it from their phones, so it must run somewhere with a web address:

- **Inside the restaurant only:** run it on any always-on computer on the restaurant Wi-Fi and share `http://<that-computer's-IP>:3000`.
- **From anywhere:** deploy to a host such as Render, Railway, Fly.io or a small VPS with the included `Dockerfile`. Attach a persistent disk/volume at `/data` so lists survive restarts, and set `ADMIN_PIN` (and `STAFF_CODE` if you like) in the host's settings.

```bash
docker build -t supply-list .
docker run -d -p 3000:3000 -v supply-data:/data -e ADMIN_PIN=your-secret-pin supply-list
```

## Tests

```bash
npm test
```

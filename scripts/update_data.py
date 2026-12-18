"""Download fresh hero stats from OpenDota and rebuild data.json and icons/.

Usage: python3 scripts/update_data.py
No dependencies beyond the standard library. Takes about 4 minutes, because the
free OpenDota API allows 60 requests per minute and matchups need one per hero.
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date

sys.path.insert(0, os.path.dirname(__file__))
from heroes_meta import ALIASES, POSITIONS  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
API = 'https://api.opendota.com/api'
CDN = 'https://cdn.cloudflare.steamstatic.com'
UA = {'User-Agent': 'dota-picker-data-updater'}

# Shrinkage towards "no effect": pairs with few games stay close to 0.
K_MATCHUP = 100
K_SYNERGY = 60
SYNERGY_DAYS = 730

SYNERGY_SQL = f"""
WITH p AS (
  SELECT pb.match_id, pb.hero_id, pb.team, (pb.team = 0) = m.radiant_win AS win
  FROM picks_bans pb JOIN matches m USING (match_id)
  WHERE pb.is_pick AND m.start_time > extract(epoch from now()) - 86400 * {SYNERGY_DAYS}
)
SELECT a.hero_id h1, b.hero_id h2, count(*) g, sum(a.win::int) w
FROM p a JOIN p b ON a.match_id = b.match_id AND a.team = b.team AND a.hero_id < b.hero_id
GROUP BY 1, 2
"""


def get(url, timeout=60, tries=6):
    """GET with retries; waits out the per-minute rate limit."""
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
                body = r.read()
            if body[:1] in (b'{', b'['):
                data = json.loads(body)
                if isinstance(data, dict) and 'error' in data:
                    raise RuntimeError(data['error'])
                return data
            return body
        except (urllib.error.URLError, RuntimeError, TimeoutError, json.JSONDecodeError) as e:
            if attempt == tries - 1:
                raise
            wait = 65 if 'rate limit' in str(e) or '429' in str(e) else 5 * (attempt + 1)
            print(f'  retry in {wait}s: {e}', flush=True)
            time.sleep(wait)


def guess_positions(roles):
    if 'Carry' in roles:
        return [1, 2]
    if 'Support' in roles:
        return [5, 4]
    return [3, 4]


def save_portraits(stats):
    """Small landscape portraits (the art of the in-game top bar), used to read
    the draft from a screen capture. Needs Pillow; skipped without it."""
    try:
        from io import BytesIO
        from PIL import Image
    except ImportError:
        print('  Pillow not installed: portraits skipped (pip install pillow)')
        return
    os.makedirs(os.path.join(ROOT, 'portraits'), exist_ok=True)
    for h in stats:
        path = os.path.join(ROOT, 'portraits', f"{h['id']}.jpg")
        if os.path.exists(path):
            continue
        png = get(CDN + h['img'].split('?')[0])
        im = Image.open(BytesIO(png)).convert('RGB').resize((64, 36), Image.LANCZOS)
        im.save(path, quality=88)
        print(f"  portrait saved: {h['localized_name']}")


def main():
    print('hero stats…', flush=True)
    stats = get(f'{API}/heroStats')
    ids = [h['id'] for h in stats]
    idx = {h: i for i, h in enumerate(ids)}
    n = len(ids)

    os.makedirs(os.path.join(ROOT, 'icons'), exist_ok=True)
    heroes = []
    for h in stats:
        pick = [h.get(f'{b}_pick') or 0 for b in range(1, 9)]
        win = [h.get(f'{b}_win') or 0 for b in range(1, 9)]
        heroes.append({
            'id': h['id'],
            'n': h['localized_name'],
            'a': h['primary_attr'],
            'r': h['roles'],
            'p': POSITIONS.get(h['id']) or guess_positions(h['roles']),
            'al': ALIASES.get(h['id'], ''),
            'wr': round(100 * sum(win) / sum(pick), 1) if sum(pick) else 50,
            'wb': [round(100 * w / p, 1) if p else 0 for w, p in zip(win, pick)],
            'pb': pick,
        })
        if h['id'] not in POSITIONS:
            print(f"  new hero without positions: {h['localized_name']} ({h['id']}), guessed from roles")
        icon = os.path.join(ROOT, 'icons', f"{h['id']}.png")
        if not os.path.exists(icon):
            png = get(CDN + h['icon'].split('?')[0])
            with open(icon, 'wb') as f:
                f.write(png)
            print(f"  icon downloaded: {h['localized_name']}")
    save_portraits(stats)
    # Zeus is served under a second name too (see ic() in index.html).
    zeus = os.path.join(ROOT, 'icons', '22.png')
    if os.path.exists(zeus):
        with open(zeus, 'rb') as a, open(os.path.join(ROOT, 'icons', 'zeus.png'), 'wb') as b:
            b.write(a.read())

    print('matchups (one request per hero)…', flush=True)
    adv = [[0] * n for _ in ids]
    games = [[0] * n for _ in ids]
    for k, h in enumerate(ids):
        for r in get(f'{API}/heroes/{h}/matchups'):
            e = r['hero_id']
            if e not in idx:
                continue
            g, w = r['games_played'], r['wins']
            adv[idx[h]][idx[e]] = round(((w + K_MATCHUP * 0.5) / (g + K_MATCHUP) - 0.5) * 1000)
            games[idx[h]][idx[e]] = g
        if k % 20 == 0:
            print(f'  {k + 1}/{n}', flush=True)
        time.sleep(1.5)

    print('synergy (SQL over pro matches)…', flush=True)
    rows = get(f'{API}/explorer?' + urllib.parse.urlencode({'sql': SYNERGY_SQL}), timeout=300)['rows']
    hw, hg = {}, {}
    for r in rows:
        for h in (r['h1'], r['h2']):
            hw[h] = hw.get(h, 0) + r['w']
            hg[h] = hg.get(h, 0) + r['g']
    syn = [[0] * n for _ in ids]
    for r in rows:
        a, b = r['h1'], r['h2']
        if a not in idx or b not in idx:
            continue
        base = (hw[a] / hg[a] + hw[b] / hg[b]) / 2
        v = round(((r['w'] + K_SYNERGY * base) / (r['g'] + K_SYNERGY) - base) * 1000)
        syn[idx[a]][idx[b]] = syn[idx[b]][idx[a]] = v

    out = {
        'syn': syn,
        'src': 'OpenDota: публичные матчи (винрейт героев по рангам), про-матчи (матчапы; синергия — про-матчи за 2 года)',
        'date': date.today().isoformat(),
        'heroes': heroes,
        'adv': adv,
        'games': games,
    }
    with open(os.path.join(ROOT, 'data.json'), 'w') as f:
        json.dump(out, f, ensure_ascii=False, separators=(',', ':'))
    print(f'done: {n} heroes, {len(rows)} synergy pairs')


if __name__ == '__main__':
    main()

import urllib.request, urllib.error, json, time

UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
}

def get(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=45) as r:
            return r.status, json.loads(r.read().decode('utf-8', 'replace'))
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode('utf-8', 'replace'))
        except Exception:
            return e.code, {}
    except Exception as e:
        return -1, {}

base = 'https://skillsmp.com/api/v1/skills/search'
for page in [15, 21, 25, 50, 100]:
    st, j = get(f'{base}?q=aa&page={page}&limit=50')
    d = (j.get('data') or {}) if isinstance(j, dict) else {}
    sk = d.get('skills') or []
    pg = d.get('pagination') or {}
    print(f'limit=50 page={page}: status={st} n={len(sk)} total={pg.get("total")} hasNext={pg.get("hasNext")} first={sk[0].get("id") if sk else None}')
    time.sleep(0.6)
print('--- limit=100 ---')
for page in [1, 3, 6, 10]:
    st, j = get(f'{base}?q=aa&page={page}&limit=100')
    d = (j.get('data') or {}) if isinstance(j, dict) else {}
    sk = d.get('skills') or []
    pg = d.get('pagination') or {}
    print(f'limit=100 page={page}: status={st} n={len(sk)} total={pg.get("total")} first={sk[0].get("id") if sk else None}')
    time.sleep(0.6)
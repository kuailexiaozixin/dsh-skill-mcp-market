import json, urllib.request, urllib.error

UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
}
BASE = 'https://market.lobehub.com'

def get(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
            b = r.read().decode('utf-8', 'replace')
            try:
                return r.status, json.loads(b)
            except Exception:
                return r.status, ('NONJSON ' + b[:80])
    except urllib.error.HTTPError as e:
        try:
            b = e.read().decode('utf-8', 'replace')[:200]
        except Exception:
            b = ''
        return e.code, b

def summarize(name, url):
    st, j = get(url)
    if isinstance(j, dict):
        keys = list(j.keys())[:8]
        items = j.get('items') or j.get('skills') or j.get('data') or []
        n = len(items) if isinstance(items, list) else '-'
        meta = {k: j.get(k) for k in ('totalCount', 'totalPages', 'currentPage', 'pageSize', 'nextCursor', 'cursor') if k in j}
        print(name, 'status=', st, 'items=', n, 'meta=', meta, 'keys=', keys)
    else:
        print(name, 'status=', st, str(j)[:140].replace(chr(10), ' '))

tests = [
    ('api skills p1', BASE + '/api/v1/skills?page=1&pageSize=24'),
    ('api skills p6', BASE + '/api/v1/skills?page=6&pageSize=24'),
    ('api skills offset120', BASE + '/api/v1/skills?offset=120&limit=24'),
    ('api skills cursor', BASE + '/api/v1/skills?limit=24&cursor='),
    ('api skills list', BASE + '/api/v1/skills/list?page=1&pageSize=24'),
]
for n, u in tests:
    summarize(n, u)

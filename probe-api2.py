import json, urllib.request, urllib.error, os

cred_path = os.path.expanduser('~/.lobehub-market/credentials.json')
cred = json.loads(open(cred_path, encoding='utf-8').read())
token = cred.get('accessToken') or cred.get('access_token') or cred.get('token') or ''
print('token present:', bool(token), 'keys:', list(cred.keys())[:8])

UA_AUTH = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    'Authorization': 'Bearer ' + token,
}
BASE = 'https://market.lobehub.com'

def get(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA_AUTH), timeout=30) as r:
            b = r.read().decode('utf-8', 'replace')
            try:
                return r.status, json.loads(b)
            except Exception:
                return r.status, ('NONJSON ' + b[:100])
    except urllib.error.HTTPError as e:
        try:
            b = e.read().decode('utf-8', 'replace')[:200]
        except Exception:
            b = ''
        return e.code, b

def summarize(name, url):
    st, j = get(url)
    if isinstance(j, dict):
        items = j.get('items') or j.get('skills') or j.get('data') or []
        n = len(items) if isinstance(items, list) else '-'
        meta = {k: j.get(k) for k in ('totalCount', 'totalPages', 'currentPage', 'pageSize', 'nextCursor', 'cursor', 'total') if k in j}
        print(name, 'status=', st, 'items=', n, 'meta=', meta)
    else:
        print(name, 'status=', st, str(j)[:140].replace(chr(10), ' '))

for p in [1, 5, 6, 20]:
    summarize(f'auth browse p{p}', f'{BASE}/api/v1/skills?page={p}&pageSize=24')

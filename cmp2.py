import urllib.request, urllib.error, json

UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept': 'application/json, text/plain, */*',
}

def get(url, method='GET', data=None):
    h = dict(UA)
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        h['content-type'] = 'application/json'
    req = urllib.request.Request(url, headers=h, method=method, data=body)
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, ''
    except Exception as e:
        return -1, str(e)[:60]

# skillhub: try POST list endpoint
for url, meth, payload in [
    ('https://api.skillhub.cn/api/v1/skills/list', 'POST', {'pageSize': 1, 'page': 1}),
    ('https://api.skillhub.cn/api/skills/list', 'POST', {'pageSize': 1, 'page': 1}),
    ('https://api.skillhub.cn/api/v1/skills', 'GET', None),
]:
    st, body = get(url, meth, payload)
    if st == 200 and body:
        try:
            j = json.loads(body)
            d = j.get('data') or j
            tot = d.get('total') or d.get('totalCount') or d.get('TotalCount') or d.get('totalNum')
            print(f'skillhub {meth} {url.split("/api")[1]} => total={tot} keys={list(d)[:8]}')
            if tot: break
        except Exception:
            print(f'skillhub {url} non-json status={st}')
    else:
        print(f'skillhub {meth} {url.split("/api")[1]} status={st}')

# clawhub: total field name
st, body = get('https://clawhub.ai/api/v1/skills?limit=1')
if st == 200:
    j = json.loads(body)
    print('clawhub keys =', list(j)[:10], '| total-ish =', j.get('total'), j.get('count'), j.get('totalSkills'))
else:
    print('clawhub status', st)

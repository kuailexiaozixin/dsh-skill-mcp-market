import urllib.request, urllib.error, re, json

UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

def get(url, accept='text/html,*/*'):
    h = dict(UA); h['accept'] = accept
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=h), timeout=40) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, ''
    except Exception as e:
        return -1, str(e)

st, home = get('https://skillsmp.com/zh')
print('home status', st, 'len', len(home))
for pat in [r'4,565,605', r'4\.5M', r'([\d,]{7,})']:
    for m in list(re.finditer(pat, home))[:3]:
        i = m.start()
        print('  MATCH', pat, '=>', re.sub(r'\s+', ' ', home[max(0, i-140):i+120])[:260])

# look for flight data with counts
for kw in ['totalSkills', 'skillCount', 'totalCount', 'numberOfItems', '4,565,605', 'repositories']:
    c = home.count(kw)
    if c:
        i = home.find(kw)
        print(f'  {kw}: {c} =>', re.sub(r'\s+', ' ', home[max(0, i-60):i+120])[:180])
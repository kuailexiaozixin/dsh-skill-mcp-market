import urllib.request, urllib.error, re

UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

def get(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read().decode('utf-8', 'replace')[:120]
        except Exception:
            return e.code, ''
    except Exception as e:
        return -1, str(e)

for path in ['/zh/creators', '/zh/creators/page/2', '/zh/creators/anthropics', '/zh/creators/anthropics/skills', '/zh/creators/anthropics/skills/page/2']:
    st, body = get('https://skillsmp.com' + path)
    links = sorted(set(re.findall(r'href="(/zh/creators/[^"]+|/creators/[^"]+)"', body)))
    ld = re.search(r'"numberOfItems":(\d+)', body)
    print(path, 'status=', st, 'len=', len(body), 'links=', len(links), 'numberOfItems=', ld.group(1) if ld else '-')
    if links:
        print('   sample:', links[:5])
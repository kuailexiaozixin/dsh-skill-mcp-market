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
        return e.code, ''
    except Exception as e:
        return -1, str(e)

tests = [
    '/creators/everyinc/hands-on-deck/skills-hands-on-deck',
    '/creators/001tmf/harness-forge',
    '/creators/001tmf/harness-forge/skills',
]
for t in tests:
    st, body = get('https://skillsmp.com' + t)
    links = sorted(set(re.findall(r'href="(/creators/[^"]+)"', body)))
    print(t, 'status=', st, 'len=', len(body), 'links=', len(links))
    if links:
        print('   ', links[:6])
import re, urllib.request, urllib.error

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

st, html = get('https://skillsmp.com/zh/skills/page/2')
print('status=', st, 'len=', len(html))
# Find a rendered card anchor (not the JSON-LD script): look for href creators in body after ld+json
i = html.find('application/ld+json')
body = html[i:] if i >= 0 else html
links = list(re.finditer(r'href="(/zh/creators/[^"]+|/creators/[^"]+)"', body))
print('body creator links:', len(links))
if links:
    j = links[3].start()
    snippet = body[j:j + 2200]
    # strip tags to see visible text
    text = re.sub(r'<[^>]+>', ' ', snippet)
    text = re.sub(r'\s+', ' ', text).strip()
    print('CARD TEXT:', text[:700])
    print('--- raw snippet head ---')
    print(snippet[:700].replace('\n', ' '))

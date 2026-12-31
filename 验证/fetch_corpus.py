#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
真实语料抓取：只抓公开网页原文，不生成、不改写、不润色。
每一篇都记录来源 URL，写进 source_index.csv，可回溯。
"""
import re, csv, os, sys, html, urllib.request, urllib.error

BASE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(BASE, 'corpus_raw')
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36')

SOURCES = [
    # (体裁, 文件名, 标题, URL, 取文方式)
    ('文学', '故乡_鲁迅', '故乡（鲁迅，1921）',
     'http://www.ziyexing.com/luxun/luxun_xs_nh_06.htm', 'p'),
    ('文学', '春_朱自清', '春（朱自清）',
     'https://www.gushiwen.cn/shiwenv.aspx?id=02f07ec4a2c4', 'p'),
    ('公文', '政府工作报告2024', '政府工作报告（2024年3月5日，李强）',
     'https://www.gov.cn/yaowen/liebiao/202403/content_6939153.htm', 'p'),
    ('随笔', '阮一峰周刊287', '科技爱好者周刊287期：禄丰恐龙谷记行（阮一峰）',
     'https://www.ruanyifeng.com/blog/2024/01/weekly-issue-287.html', 'h2split'),
    ('口语', '阮一峰287留言', '周刊287期读者留言（真实读者即兴发言）',
     'https://www.ruanyifeng.com/blog/2024/01/weekly-issue-287.html', 'comments'),
    ('文学', '春_朱自清', '春（朱自清）',
     'https://news.jschina.com.cn/2023/qgdsh/wyld/zp/202304/t20230427_3205883.shtml', 'p'),
    ('文学', '济南的冬天_老舍', '济南的冬天（老舍）',
     'https://libx.czu.cn/2026/0309/c6411a170644/page.htm', 'p'),
    ('新闻', '江淮粮仓扩容记', '江淮粮仓"扩容"记（新华社2024-11-20）',
     'http://www.news.cn/politics/20241120/73b74cc94a7b48cfa99582ba0fffacc7/c.html', 'p'),
    ('新闻', '守边奶奶尼玛', '"守边奶奶"尼玛（新华社2024-11-11）',
     'http://www.news.cn/gongyi/20241112/0141233cf9694780a285d048e83f5160/c.html', 'p'),
    ('公文', '政府工作报告2023', '政府工作报告（2023年3月5日，李克强）',
     'https://www.gov.cn/gongbao/content/2023/content_5747260.htm', 'p'),
    ('随笔', '阮一峰周刊379', '科技爱好者周刊379期（阮一峰）',
     'http://www.ruanyifeng.com/blog/2025/12/weekly-issue-379.html', 'h2split'),
    ('俚语', '吴江松陵方言谚语', '吴江松陵方言·民谚俗语（吴江通地方志）',
     'http://www.wujiangtong.com/webpages/DetailNews.aspx?id=14455', 'p'),
    ('俚语', '上党民间顺口溜', '妙趣横生的上党民间顺口溜（黄河新闻网）',
     'https://cz.sxgov.cn/content/2025-06/10/content_13453431.htm', 'p'),
]

def fetch(url):
    req = urllib.request.Request(url, headers={
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9',
    })
    with urllib.request.urlopen(req, timeout=30) as r:
        raw = r.read()
    for enc in ('utf-8', 'gb18030'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode('utf-8', 'replace')

def strip_tags(s):
    s = re.sub(r'(?is)<(script|style).*?</\1>', ' ', s)
    s = re.sub(r'(?s)<br\s*/?>', '\n', s)
    s = re.sub(r'(?s)</p>', '\n', s)
    s = re.sub(r'(?s)<[^>]+>', '', s)
    s = html.unescape(s)
    s = s.replace('\u3000', ' ').replace('\xa0', ' ')
    lines = [re.sub(r'[ \t]+', ' ', ln).strip() for ln in s.split('\n')]
    out, prev = [], None
    for ln in lines:
        if not ln or ln == prev:
            continue
        out.append(ln)
        prev = ln
    return '\n'.join(out)

def paras(page):
    body = re.search(r'(?is)<body.*?>(.*)</body>', page)
    page = body.group(1) if body else page
    ps = re.findall(r'(?is)<p[^>]*>(.*?)</p>', page)
    txt = '\n'.join(strip_tags(p) for p in ps)
    return txt

def comments(page):
    """读者留言：只取正文段落，去掉引用块和时间戳行。"""
    m = re.search(r'(?is)id="comment".*?(?=<footer|class="footer)', page)
    seg = m.group(0) if m else page
    txt = paras(seg)
    keep = []
    for ln in txt.split('\n'):
        if re.search(r'\d{4}年\d{1,2}月\d{1,2}日\s+\d{1,2}:\d{2}', ln):
            continue
        if ln.strip() in ('说：', '说:', '#'):
            continue
        keep.append(ln)
    return '\n'.join(keep)

def main():
    rows = []
    for genre, name, title, url, mode in SOURCES:
        d = os.path.join(RAW, genre)
        os.makedirs(d, exist_ok=True)
        try:
            page = fetch(url)
            if mode == 'comments':
                txt = comments(page)
            else:
                txt = paras(page)
            chars = len(re.sub(r'\s', '', txt))
            if chars < 200:
                print(f'✗ {name}: 只取到 {chars} 字，跳过（不拿残片充数）')
                continue
            path = os.path.join(d, name + '.txt')
            with open(path, 'w', encoding='utf-8') as f:
                f.write(txt)
            rows.append([genre, name, title, url, chars, mode])
            print(f'✓ {name}: {chars} 字')
        except Exception as e:
            print(f'✗ {name}: {type(e).__name__} {e}')

    idx = os.path.join(BASE, 'source_index.csv')
    new = not os.path.exists(idx)
    with open(idx, 'a', encoding='utf-8-sig', newline='') as f:
        w = csv.writer(f)
        if new:
            w.writerow(['体裁', '文件名', '标题', '来源URL', '字数', '取文方式'])
        w.writerows(rows)
    print(f'\n登记 {len(rows)} 篇 → source_index.csv')

if __name__ == '__main__':
    main()

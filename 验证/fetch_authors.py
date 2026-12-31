#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
同作者语料抓取：要验「像不像同一个人」，必须有同一个人写的多篇。

两位作者，各 15 篇 / 12 篇，全部公开原文：
  鲁迅   《呐喊》15 篇（子夜星·鲁迅文集，公版）
  阮一峰 科技周刊 12 期（作者本人博客）

选这两位是有意的：一个是 1920 年代的白话小说，一个是当代技术随笔，
跨了近一百年。如果工具连这两个人的差别都分不出，那它测的就不是笔迹。
"""
import os, sys, csv, re
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fetch_corpus import fetch, paras, BASE

RAW = os.path.join(BASE, 'corpus_same_author')

LUXUN = [(f'呐喊{n:02d}', f'http://www.ziyexing.com/luxun/luxun_xs_nh_{n:02d}.htm') for n in range(1, 16)]

RUAN = [
    ('周刊382', 'https://www.ruanyifeng.com/blog/2026/01/weekly-issue-382.html'),
    ('周刊383', 'https://www.ruanyifeng.com/blog/2026/01/weekly-issue-383.html'),
    ('周刊384', 'https://www.ruanyifeng.com/blog/2026/02/weekly-issue-384.html'),
    ('周刊385', 'https://www.ruanyifeng.com/blog/2026/02/weekly-issue-385.html'),
    ('周刊386', 'https://www.ruanyifeng.com/blog/2026/02/weekly-issue-386.html'),
    ('周刊387', 'https://www.ruanyifeng.com/blog/2026/03/weekly-issue-387.html'),
    ('周刊388', 'https://www.ruanyifeng.com/blog/2026/03/weekly-issue-388.html'),
    ('周刊389', 'https://www.ruanyifeng.com/blog/2026/03/weekly-issue-389.html'),
    ('周刊377', 'https://www.ruanyifeng.com/blog/2025/12/weekly-issue-377.html'),
    ('周刊378', 'https://www.ruanyifeng.com/blog/2025/12/weekly-issue-378.html'),
    ('周刊379', 'https://www.ruanyifeng.com/blog/2025/12/weekly-issue-379.html'),
    ('周刊380', 'https://www.ruanyifeng.com/blog/2026/01/weekly-issue-380.html'),
    ('周刊381', 'https://www.ruanyifeng.com/blog/2026/01/weekly-issue-381.html'),
]

def title_of(page):
    m = re.search(r'(?is)<title>(.*?)</title>', page)
    return re.sub(r'\s+', ' ', m.group(1)).strip() if m else ''

def main():
    rows = []
    for author, items in (('鲁迅', LUXUN), ('阮一峰', RUAN)):
        d = os.path.join(RAW, author)
        os.makedirs(d, exist_ok=True)
        for name, url in items:
            try:
                page = fetch(url)
                txt = paras(page)
                chars = len(re.sub(r'\s', '', txt))
                if chars < 300:
                    print(f'✗ {author}/{name}: 只取到 {chars} 字，跳过')
                    continue
                with open(os.path.join(d, name + '.txt'), 'w', encoding='utf-8') as f:
                    f.write(txt)
                rows.append([author, name, title_of(page), url, chars])
                print(f'✓ {author}/{name}: {chars} 字')
            except Exception as e:
                print(f'✗ {author}/{name}: {type(e).__name__} {e}')

    idx = os.path.join(BASE, 'source_index_同作者.csv')
    with open(idx, 'w', encoding='utf-8-sig', newline='') as f:
        w = csv.writer(f)
        w.writerow(['作者', '文件名', '页面标题', '来源URL', '字数'])
        w.writerows(rows)
    print(f'\n登记 {len(rows)} 篇 → source_index_同作者.csv')

if __name__ == '__main__':
    main()

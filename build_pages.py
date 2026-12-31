#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 你的笔迹.html 生成 index.html，供 GitHub Pages 根路径直接访问。

为什么要生成而不是手写：
    GitHub Pages 的根路径只认 index.html。如果把工具内容直接写进 index.html，
    仓库里就有两份一模一样的源码，改一处忘一处，两边就会判得不一样。

所以：你的笔迹.html 是唯一源头，index.html 是它生成的副本。
   改了源头就跑一次这个脚本，不要手改 index.html。

用法：
    python3 build_pages.py
"""
import pathlib, re, sys

d = pathlib.Path(__file__).resolve().parent
src = d / '你的笔迹.html'
dst = d / 'index.html'

if not src.exists():
    sys.exit('找不到源头文件：' + str(src))

html = src.read_text(encoding='utf-8')

# 在 <head> 后插一行来源标记，方便在网页源码里一眼认出这是生成的
mark = ('<!-- 本文件由 build_pages.py 从 你的笔迹.html 生成，请勿手改。\n'
        '     改源头后跑：python3 build_pages.py -->\n')
if '<head>' in html:
    html = html.replace('<head>', '<head>\n' + mark, 1)
else:
    html = mark + html

# Pages 上给一个明确的标题后缀，避免与本地文件混淆
html = re.sub(r'<title>(.*?)</title>',
              lambda m: '<title>' + m.group(1) + '</title>', html, count=1)

dst.write_text(html, encoding='utf-8')
print('已生成 index.html：' + str(len(html)) + ' 字符')

#!/usr/bin/python3
"""检查发布分支和文件路径，避免把本机凭据、依赖或业务数据传到仓库。"""
import pathlib
import subprocess
import sys

for line in sys.stdin:
    old, new, ref = line.split()
    if ref != 'refs/heads/main' or new == '0' * 40:
        sys.exit('只接收 main 分支，不能删除发布分支。')
    if old != '0' * 40 and subprocess.run(['git', 'merge-base', '--is-ancestor', old, new]).returncode:
        sys.exit('发布分支只接受向前提交，请先合并远端修改。')
    names = subprocess.check_output(['git', 'ls-tree', '-r', '--name-only', '-z', new]).decode().split('\0')
    for name in filter(None, names):
        parts = pathlib.PurePosixPath(name).parts
        if any(part in {'.data', '.next', 'node_modules', '.ssh'} for part in parts):
            sys.exit('拒绝接收运行数据、构建目录或 SSH 配置。')
        if any(part.startswith('.env') and part != '.env.example' for part in parts):
            sys.exit('环境文件不能进入 Git，请仅提交 .env.example。')

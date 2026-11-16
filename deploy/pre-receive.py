#!/usr/bin/python3
"""检查发布分支和文件路径，避免把本机凭据、依赖或业务数据传到仓库。"""
import pathlib
import subprocess
import sys

# Git 每次更新引用都会传入旧 SHA、新 SHA 和引用名称。
for line in sys.stdin:
    # 分别取得当前分支的旧提交、目标提交和引用。
    old, new, ref = line.split()
    # 只允许更新 main，零 SHA 表示删除分支，必须拒绝。
    if ref != 'refs/heads/main' or new == '0' * 40:
        sys.exit('只接收 main 分支，不能删除发布分支。')
    # 已经存在的发布分支只接受快进，不能通过强推丢失历史。
    if old != '0' * 40 and subprocess.run(['git', 'merge-base', '--is-ancestor', old, new]).returncode:
        sys.exit('发布分支只接受向前提交，请先合并远端修改。')
    # 读取目标提交完整文件清单，以空字节分隔兼容带空格的路径。
    names = subprocess.check_output(['git', 'ls-tree', '-r', '--name-only', '-z', new]).decode().split('\0')
    # 逐条检查实际进入目标提交的文件，而不仅检查本次新增文件。
    for name in filter(None, names):
        # 把路径拆成目录段，避免用模糊子串误判文件名。
        parts = pathlib.PurePosixPath(name).parts
        # 拒绝业务数据、构建产物、依赖和 SSH 凭据目录进入仓库。
        if any(part in {'.data', '.next', 'node_modules', '.ssh'} for part in parts):
            sys.exit('拒绝接收运行数据、构建目录或 SSH 配置。')
        # 环境文件只允许无真实密钥的示例文件。
        if any(part.startswith('.env') and part != '.env.example' for part in parts):
            sys.exit('环境文件不能进入 Git，请仅提交 .env.example。')

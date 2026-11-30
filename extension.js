const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 基于 QuickPick 的 ZIP 文件选择器：
// - 上下键浏览目录，回车进入目录 / 选中 ZIP 文件
// - 直接输入路径回车：是目录则进入，是 .zip 文件则选中（支持绝对路径、相对当前目录、~ 开头）
function pickZipFile(startDir) {
    const qp = vscode.window.createQuickPick();
    qp.placeholder = '输入路径回车（目录则进入，ZIP 文件则选中）；或用上下键浏览';
    qp.matchOnDescription = false;
    let currentDir = startDir;
    let done = false;

    async function refresh(dir) {
        currentDir = dir;
        qp.busy = true;
        qp.title = `选择 ZIP 文件 — ${dir}`;
        const items = [];
        const parent = path.dirname(dir);
        if (parent !== dir) {
            items.push({ label: '..', description: '上级目录', isDir: true, fullPath: parent });
        }
        try {
            const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(dir));
            entries.sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
            for (const [name, type] of entries) {
                const isDir = type === vscode.FileType.Directory;
                const isZip = type === vscode.FileType.File && name.toLowerCase().endsWith('.zip');
                if (!isDir && !isZip) {
                    continue;
                }
                items.push({
                    label: name,
                    description: isDir ? '目录' : 'ZIP 文件',
                    iconPath: new vscode.ThemeIcon(isDir ? 'folder' : 'file-zip'),
                    isDir,
                    fullPath: path.join(dir, name)
                });
            }
        } catch (err) {
            items.push({ label: `（无法读取目录: ${err.message}）`, alwaysShow: true, noAction: true });
        }
        qp.items = items;
        qp.busy = false;
    }

    function resolveTyped(typed) {
        let p = typed.trim();
        if (!p) {
            return null;
        }
        if (p === '~' || p.startsWith('~/') || p.startsWith('~' + path.sep)) {
            p = path.join(os.homedir(), p.slice(1));
        } else if (!path.isAbsolute(p)) {
            p = path.join(currentDir, p);
        }
        return path.normalize(p);
    }

    return new Promise((resolve) => {
        qp.onDidAccept(async () => {
            if (done) {
                return;
            }
            // 优先把输入框内容当作路径处理：存在的目录进入，存在的 .zip 选中
            const typedPath = resolveTyped(qp.value);
            if (typedPath) {
                try {
                    const st = await vscode.workspace.fs.stat(vscode.Uri.file(typedPath));
                    if (st.type === vscode.FileType.Directory) {
                        qp.value = '';
                        await refresh(typedPath);
                        return;
                    }
                    if (typedPath.toLowerCase().endsWith('.zip')) {
                        done = true;
                        qp.hide();
                        resolve(typedPath);
                        return;
                    }
                } catch (err) {
                    // 路径不存在，按选中项处理
                }
            }
            const sel = qp.activeItems[0];
            if (!sel || sel.noAction) {
                return;
            }
            if (sel.isDir) {
                qp.value = '';
                await refresh(sel.fullPath);
            } else {
                done = true;
                qp.hide();
                resolve(sel.fullPath);
            }
        });
        qp.onDidHide(() => {
            qp.dispose();
            if (!done) {
                resolve(undefined);
            }
        });
        refresh(currentDir);
        qp.show();
    });
}

function activate(context) {
    const disposable = vscode.commands.registerCommand('azkabanSimulator.open', () => {
        const panel = vscode.window.createWebviewPanel(
            'azkabanSimulator',
            'Azkaban Simulator',
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'web')]
            }
        );

        panel.webview.html = getIndexHtml(context.extensionUri, panel.webview);

        panel.webview.onDidReceiveMessage(
            async (message) => {
                if (!message || !message.type) {
                    return;
                }
                switch (message.type) {
                    case 'selectZip': {
                        const startDir = (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0])
                            ? vscode.workspace.workspaceFolders[0].uri.fsPath
                            : os.homedir();
                        const zipPath = await pickZipFile(startDir);
                        if (zipPath) {
                            try {
                                const data = await vscode.workspace.fs.readFile(vscode.Uri.file(zipPath));
                                const base64 = Buffer.from(data).toString('base64');
                                panel.webview.postMessage({
                                    type: 'zipContent',
                                    base64: base64,
                                    filename: path.basename(zipPath)
                                });
                            } catch (err) {
                                vscode.window.showErrorMessage(`读取 ZIP 失败: ${err.message}`);
                            }
                        }
                        break;
                    }
                    case 'openJob': {
                        openJobPanel(context, message.params);
                        break;
                    }
                }
            },
            undefined,
            context.subscriptions
        );
    });

    context.subscriptions.push(disposable);
}

function openJobPanel(context, params) {
    const panel = vscode.window.createWebviewPanel(
        'azkabanSimulatorJob',
        `Job: ${(params && params.node) || '详情'}`,
        vscode.ViewColumn.Two,
        {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'web')]
        }
    );

    const query = new URLSearchParams(params).toString();
    const jobFilePath = path.join(context.extensionPath, 'web', 'job.html');
    let html = fs.readFileSync(jobFilePath, 'utf8');

    // 注入 VS Code Webview 所需的参数，避免依赖 URL query string
    const injectScript = `<script>
        window.__vscodeJobParams = new URLSearchParams(${JSON.stringify(query)});
    </script>`;
    html = html.replace('</head>', injectScript + '</head>');

    html = replaceLocalResources(html, context.extensionUri, panel.webview, 'web');

    panel.webview.html = html;
}

function getIndexHtml(extensionUri, webview) {
    const indexPath = path.join(extensionUri.fsPath, 'web', 'index.html');
    let html = fs.readFileSync(indexPath, 'utf8');

    // 把本地 JS/CSS 资源路径替换成 VS Code Webview 可访问的 URI
    html = replaceLocalResources(html, extensionUri, webview, 'web');

    // 注入与 VS Code 扩展通信的桥接脚本
    const bridgeScript = `<script>
        (function() {
            const vscode = acquireVsCodeApi();

            // 将拖拽/点击选择文件的行为改为调用扩展的文件选择框
            const dropArea = document.getElementById('drop-area');
            if (dropArea) {
                const p = dropArea.querySelector('p');
                if (p) {
                    p.textContent = '点击此处选择 ZIP 文件（VS Code 内使用）';
                }
                dropArea.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    vscode.postMessage({ type: 'selectZip' });
                });
                ['dragenter', 'dragover', 'dragleave', 'drop'].forEach((eventName) => {
                    dropArea.addEventListener(eventName, (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                    }, false);
                });
            }

            // 接收扩展传回的文件内容并交给原有的 handleFiles 处理
            window.addEventListener('message', (event) => {
                const message = event.data;
                if (message && message.type === 'zipContent') {
                    const binary = atob(message.base64);
                    const bytes = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i++) {
                        bytes[i] = binary.charCodeAt(i);
                    }
                    const arrayBuffer = bytes.buffer;
                    const file = new File([arrayBuffer], message.filename || 'workflow.zip', { type: 'application/zip' });
                    if (typeof handleFiles === 'function') {
                        handleFiles([file]);
                    }
                }
            });

            // 拦截 job 详情链接，在 VS Code 中打开新的 Webview 面板
            document.addEventListener('click', (e) => {
                const a = e.target.closest('a');
                if (a && a.getAttribute('href')) {
                    const href = a.getAttribute('href');
                    if (href.indexOf('job.html') !== -1) {
                        e.preventDefault();
                        const qIndex = href.indexOf('?');
                        const params = {};
                        if (qIndex !== -1) {
                            new URLSearchParams(href.substring(qIndex + 1)).forEach((v, k) => {
                                params[k] = v;
                            });
                        }
                        vscode.postMessage({ type: 'openJob', params: params });
                    }
                }
            });
        })();
    </script>`;

    html = html.replace('</body>', bridgeScript + '</body>');
    return html;
}

function replaceLocalResources(html, extensionUri, webview, folder) {
    const webRoot = vscode.Uri.joinPath(extensionUri, folder);
    return html.replace(/(src|href)=(["'])([^"']+)\2/g, (match, attr, quote, p) => {
        if (/^(https?|data|blob|javascript):/i.test(p)) {
            return match;
        }
        if (p.startsWith('#')) {
            return match;
        }
        // job.html 的链接通过消息机制处理，保持原始 href 不变
        if (attr === 'href' && p.indexOf('job.html') !== -1) {
            return match;
        }
        const uri = webview.asWebviewUri(vscode.Uri.joinPath(webRoot, p));
        return `${attr}=${quote}${uri}${quote}`;
    });
}

function deactivate() {}

module.exports = { activate, deactivate };

export function renderPage(entry, id, desk, board = false) {
  if (board) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>交流展循环播报大屏</title>
<link rel="stylesheet" href="/festival.css">
</head>
<body data-screen="board" data-build="${id}">
<main id="board" aria-label="循环播报大屏">
  <p id="live-status" role="status">正在读取赛程</p>
  <section id="board-card" aria-live="assertive" aria-atomic="true"></section>
  <section id="board-upnext" aria-label="接下来的场次"></section>
  <form id="board-settings" aria-label="大屏设置"></form>
  <p id="board-notice" role="status"></p>
</main>
<script type="module" src="/${entry}"></script>
</body></html>`;
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>赛程与交流展</title>
<link rel="stylesheet" href="/festival.css">
</head>
<body data-desk="${desk}" data-build="${id}">
<header>
<div><h1>赛程与交流展</h1><p>本地演示日程</p></div>
<nav><a href="/">观众入口</a><a href="/desk">场务入口</a><a href="/board">播报大屏</a></nav>
</header>
<main>
<p id="live-status" role="status">正在读取赛程</p>
<div id="filters"></div>
<div id="view-buttons"></div>
<aside id="program-updates" aria-label="最新变更"></aside>
<section id="sessions" aria-label="节目"></section>
<section id="tool" aria-label="计划与场务" hidden></section>
</main>
<script type="module" src="/${entry}"></script>
</body></html>`;
}

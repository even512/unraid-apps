// Takt aus einem Worker: Browser bremsen Timer verborgener Seiten, Worker aber nicht.
setInterval(() => postMessage(0), 100);

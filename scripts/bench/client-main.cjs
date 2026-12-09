const { app, BrowserWindow } = require('electron')

app.commandLine.appendSwitch('remote-debugging-port', '0')
app.commandLine.appendSwitch('disable-gpu')

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: { backgroundThrottling: false }
  })
  await win.loadURL(process.env.BOTARK_BENCH_HTML)
})

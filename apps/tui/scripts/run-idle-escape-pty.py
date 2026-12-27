import os,pty,subprocess,time,select,sys
for scenario in (sys.argv[1:] or ['idle','active','tree','draft']):
 marker='/tmp/escape-'+scenario
 for suffix in ['.ready','.rows']:
  try: os.unlink(marker+suffix)
  except FileNotFoundError: pass
 master,slave=pty.openpty()
 p=subprocess.Popen(['node','--import','tsx','scripts/idle-escape-pty-smoke.ts',scenario,marker],stdin=slave,stdout=slave,stderr=slave,env={**os.environ,'TERM':'xterm-256color'})
 os.close(slave); out=b''; ready=None; start=time.monotonic()
 keys = {
  'draft': [(0, b'unsent draft'), (.1, b'\x1b'), (.45, b'\x1b')],
  'tree': [(0, b'\x1b'), (.15, b'\x1b'), (.55, b'\x1b')],
 }.get(scenario, [(0, b'\x1b')])
 while p.poll() is None and time.monotonic()-start<30:
  if select.select([master],[],[],.05)[0]:
   try:out+=os.read(master,65536)
   except OSError:break
  # Drain output between keystrokes. A full PTY buffer can stall the renderer
  # until both Esc presses are already waiting in the same input chunk.
  if ready is None and os.path.exists(marker+'.ready'):
   ready = time.monotonic()
  if ready is not None and keys and time.monotonic() - ready >= keys[0][0]:
   os.write(master, keys.pop(0)[1])
 p.wait(timeout=10)
 open(marker+'.log','wb').write(out)
 print(scenario,p.returncode)
 if p.returncode: print(out[-3000:].decode(errors='replace'));sys.exit(1)

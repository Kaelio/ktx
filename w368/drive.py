import re,sys,time,threading
from winpty import PtyProcess
import ctypes; ctypes.windll.kernel32.SetConsoleCtrlHandler(None,False)  # the runner may start us with Ctrl-C ignored, which children inherit
p=PtyProcess.spawn(['node',sys.argv[2]],cwd='packages/cli',dimensions=(40,160)); out=[]
def rd():
    while True:
        try: out.append(p.read(4096))
        except EOFError: return
threading.Thread(target=rd,daemon=True).start(); t=time.time(); sent=None
while time.time()-t<60 and p.isalive():
    if sent is None and 'INGEST RUNNING' in ''.join(out): time.sleep(.5); p.write('\x03'); sent=time.time()
    time.sleep(.1)
end=time.time(); time.sleep(.5); s=re.sub(r'\x1b\[[0-9;?]*[ -/]*[@-~]','\n',''.join(out))
print('=====',sys.argv[1])
for l in re.split(r'[\r\n]+',s):
    if any(k in l for k in('MODE','INGEST','Error','rror:')): print('  ',l.strip())
print('   sent Ctrl-C:',sent is not None,'| ended %.1fs after it'%(end-sent) if sent else '','| exit',p.exitstatus)

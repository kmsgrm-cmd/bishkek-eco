import json,sys
t=open(sys.argv[1]).read(); s=json.load(open(sys.argv[2]))
j=json.dumps(s,ensure_ascii=False,separators=(',',':')).replace('</','<\\/')
open(sys.argv[3],'w').write(t.replace('/*SNAPSHOT*/',j))

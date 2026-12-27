"""Generate an original LeagueAccounts teaser timeline for Bloodshot 0.1.1."""
import json
from pathlib import Path
FPS=30
P=Path(__file__).parent
media={"background":{"type":"gradient","from":"#020B13","to":"#112C37","angle":35},"gold":{"type":"solid","color":"#C8AA6E"},"frame":{"type":"solid","color":"#5B5038","radius":8},"shadow":{"type":"solid","color":"#00000066","radius":10},"icon":"../../assets/icon.png"}
for name in ("grid","search-empty","search-h","search-hex","search-detail","tft","panel"):
    media[name]=f"plates/{name}.png"
clips=[]
def clip(id,src,at,duration,track,rect=None,**kw):
    d=dict(id=id,track=track,src=src,at=at,**{"in":0},duration=duration,audio=False)
    if rect:d["rect"]=rect
    d.update(kw);clips.append(d)
def keys(*values):
    return [{"at":at,"value":value,"ease":"smooth"} for at,value in values]
def text(id,label,size,ink,at,duration,rect,align="left",face="body",delay=0):
    src=f"text-{id}"
    media[src]=dict(type="text",text=label,size=size,color=ink,align=align,valign="center",font=f"../../app/assets/fonts/{face}.otf")
    clip(id,src,at+delay,duration-delay,8+len(clips),rect,transform={"opacity":keys((0,0),(10,1)), "ty":keys((0,14),(14,0))})
def title(s,at,duration,idx,title,sub,rect_x):
    text(f"label-{s}",f"LEAGUE ACCOUNTS  /  {idx:02d}",16,"#C8AA6E",at,duration,[rect_x,76,392,30],face="caps")
    text(f"title-{s}",title,52,"#F0E6D2",at,duration,[rect_x,148,392,150],face="title",delay=4)
    text(f"subtitle-{s}",sub,23,"#B9B0A0",at,duration,[rect_x,310,384,100],delay=10)
    clip(f"rule-{s}","gold",at+10,duration-10,6,[rect_x,436,74,2],transform={"scale_x":keys((0,0.01),(18,1))})
    text(f"foot-{s}","SIMULATED ACCOUNTS  •  BROWSER DEMO",14,"#9B9B92",at,duration,[rect_x,610,392,28],face="caps")
def card(s,src,at,duration,rect,fit="contain"):
    x,y,w,h=rect
    clip(f"shadow-{s}","shadow",at,duration,2,[x+10,y+12,w+8,h+8])
    clip(f"frame-{s}","frame",at,duration,3,[x-4,y-4,w+8,h+8])
    clip(f"ui-{s}",src,at,duration,4,rect,fit=fit,transform={"opacity":keys((0,0),(12,1)),"ty":keys((0,20),(16,0),(duration-1,-5))})
clip("bg","background",0,600,0)
title("grid",0,120,1,"All your\naccounts.","Ranks, levels and decay\nat a glance.",52)
card("grid","grid",0,120,[448,112,800,478])
title("search",120,126,2,"Find the\nright one.","Search by Riot ID, name\nor region in seconds.",846)
# Animate a real search by using four UI captures taken after each typed prefix.
clip("shadow-search","shadow",120,126,2,[56,124,776,504])
clip("frame-search","frame",120,126,3,[42,108,776,504])
for i,(src,at,duration) in enumerate([("search-empty",120,20),("search-h",140,9),("search-hex",149,10),("search-detail",159,87)]):
    clip(f"search-stage-{i}",src,at,duration,4,[46,112,768,496],fit="contain",transform={"opacity":keys((0,0),(10,1))} if i==0 else {})
title("tft",246,126,3,"Two games.\nOne library.","League of Legends\nand Teamfight Tactics.",52)
card("tft","tft",246,126,[448,112,800,478])
title("panel",372,126,4,"Switch\nwith ease.","A compact switch panel.\nNo clutter.",88)
card("panel","panel",372,126,[712,142,460,376])
clip("brand-icon","icon",498,102,3,[596,94,88,88],transform={"opacity":keys((0,0),(12,1)),"ty":keys((0,18),(14,0))})
text("brand","LEAGUE ACCOUNTS",64,"#F0E6D2",498,102,[80,222,1120,96],"center","title",4)
clip("brand-rule","gold",512,88,6,[530,344,220,2],transform={"scale_x":keys((0,0.01),(18,1))})
text("cta","Try the interactive demo",34,"#C8AA6E",498,102,[150,376,980,60],"center","heading",12)
text("url","tariolle.github.io/LeagueAccounts/",19,"#A09B8C",498,102,[100,466,1080,42],"center","body",18)
text("disclaimer","Sample accounts only  •  Windows app available on GitHub",15,"#859096",498,102,[80,610,1120,36],"center","body",20)
(P/"project.json").write_text(json.dumps({"version":1,"rate":str(FPS),"size":[1280,720],"media":media,"markers":{"intro":0,"search":120,"tft":246,"switch":372,"outro":498},"clips":clips},indent=2)+"\n")

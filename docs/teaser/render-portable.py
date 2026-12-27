"""Portable plate rasterizer for the authored Bloodshot project.

Bloodshot's native renderer is the reference path. On a headless Linux machine
without its native rendering host, rasterize this restricted timeline's
solid/gradient/text/image layers and encode individual silent shot plates.
Bloodshot's official project-edit CLI then cuts those plates into the final film.
"""
import json, math, os, subprocess, sys
from pathlib import Path
from PIL import Image, ImageColor, ImageDraw, ImageFont
import numpy as np
P=Path(__file__).parent
doc=json.loads((P/"project.json").read_text())
dest=Path(sys.argv[1] if len(sys.argv)>1 else "target/teaser-shots").resolve()
dest.mkdir(parents=True,exist_ok=True)
W,H=doc["size"]
FPS=int(doc["rate"])
codec=os.environ.get("FFMPEG","ffmpeg")
def color(c):return ImageColor.getcolor(c,"RGBA")
def ramp(v,t):
    if not isinstance(v,list):return v
    for a,b in zip(v,v[1:]):
        if t<b["at"]:
            u=max(0,min(1,(t-a["at"])/(b["at"]-a["at"])))
            if a.get("ease")=="smooth":u=u*u*(3-2*u)
            return a["value"]+(b["value"]-a["value"])*u
    return v[-1]["value"]
def raster(c):
    x,y,w,h=c.get("rect",[0,0,W,H]);m=doc["media"][c["src"]]
    if isinstance(m,str):
        im=Image.open(P/m).convert("RGBA")
        scale=min(w/im.width,h/im.height)
        im=im.resize((round(im.width*scale),round(im.height*scale)),Image.Resampling.LANCZOS)
        p=Image.new("RGBA",(w,h));p.alpha_composite(im,((w-im.width)//2,(h-im.height)//2));return p
    if m["type"]=="gradient":
        yy,xx=np.mgrid[0:h,0:w];theta=math.radians(m.get("angle",0))
        v=xx*math.cos(theta)+yy*math.sin(theta);v=(v-v.min())/(v.max()-v.min())
        a=np.array(color(m["from"]));b=np.array(color(m["to"]))
        return Image.fromarray((a+(b-a)*v[...,None]).round().astype("uint8"))
    im=Image.new("RGBA",(w,h));d=ImageDraw.Draw(im)
    if m["type"]=="solid":
        d.rounded_rectangle((0,0,w-1,h-1),radius=m.get("radius",0),fill=color(m["color"]))
    elif m["type"]=="text":
        size=m["size"]
        while True:
            font=ImageFont.truetype(str(P/m["font"]),size)
            b=d.multiline_textbbox((0,0),m["text"],font=font,spacing=5)
            if b[2]-b[0]<=w and b[3]-b[1]<=h:break
            size-=1
            if size<10:raise ValueError(c["id"]+" cannot fit text")
        xx=(w-(b[2]-b[0]))//2-b[0] if m.get("align")=="center" else -b[0]
        yy=(h-(b[3]-b[1]))//2-b[1]
        d.multiline_text((xx,yy),m["text"],font=font,fill=color(m["color"]),spacing=5,align=m.get("align","left"))
    else:raise ValueError(m["type"])
    return im
layers=[(c,raster(c)) for c in sorted(doc["clips"],key=lambda c:c["track"])]
def frame(f):
    out=Image.new("RGBA",(W,H),(2,11,19,255))
    for c,base in layers:
        t=f-c["at"]
        if not 0<=t<c["duration"]:continue
        x,y,w,h=c.get("rect",[0,0,W,H]);tr=c.get("transform",{})
        opacity=ramp(tr.get("opacity",1),t)
        if opacity<=0:continue
        sx=ramp(tr.get("scale_x",1),t);sy=ramp(tr.get("scale_y",1),t)
        new=(max(1,round(w*sx)),max(1,round(h*sy)))
        im=base if new==(w,h) else base.resize(new,Image.Resampling.BICUBIC)
        if opacity<.999:
            im=im.copy();im.putalpha(im.getchannel("A").point(lambda a:round(a*opacity)))
        x=round(x+(w-new[0])/2+ramp(tr.get("tx",0),t))
        y=round(y+(h-new[1])/2+ramp(tr.get("ty",0),t))
        out.alpha_composite(im,(x,y))
    return out.convert("RGB")
marks=[0,*[v for k,v in doc["markers"].items() if v>0],max(c["at"]+c["duration"] for c in doc["clips"])]
for i,(a,b) in enumerate(zip(marks,marks[1:]),1):
    output=dest/f"shot{i}.mp4"
    proc=subprocess.Popen([codec,"-hide_banner","-loglevel","error","-y","-f","rawvideo","-pix_fmt","rgb24","-s",f"{W}x{H}","-r",str(FPS),"-i","-","-an","-c:v","libx264","-preset","fast","-crf","20","-pix_fmt","yuv420p","-movflags","+faststart",str(output)],stdin=subprocess.PIPE)
    for f in range(a,b):
        im=frame(f)
        if f==72:im.save(dest/"poster.jpg",quality=90)
        if f==a+round((b-a)/2):im.save(dest/f"still{i}.png")
        proc.stdin.write(im.tobytes())
    proc.stdin.close()
    if proc.wait():raise RuntimeError("FFmpeg shot encoding failed")
    print(output,flush=True)

"""Assemble comparisons from the original photos and BrickKit output, without changing scoring inputs."""
from pathlib import Path
import cv2
from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageOps

p = Path(__file__).resolve().parents[1]/'out/flight1215-v2'
raw = sorted(Path('D:/bingdown/飞行器').glob('MVIMG_20261215_*.jpg'))
font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 23)

def clean(path):
    b = Image.open(path).convert('RGB')
    bb = ImageChops.difference(b, Image.new('RGB', b.size, 'white')).convert('L').point(lambda v: 255 if v>62 else 0).getbbox()
    return b.crop((bb[0]-12,bb[1]-12,bb[2]+12,bb[3]+12))

def place(s,im,x,y,w,h):
    im = ImageOps.contain(im,(w,h))
    s.paste(im,(x+(w-im.width)//2,y+(h-im.height)//2))

def frame85():
    data=raw[14].read_bytes()
    offset=data.index(b'ftypmp42')-4
    video=p/'evidence/4.mp4'
    video.parent.mkdir(exist_ok=True)
    video.write_bytes(data[offset:])
    stream=cv2.VideoCapture(str(video))
    stream.set(1,85)
    ok,frame=stream.read()
    stream.release()
    if not ok:
        raise ValueError('无法读取横桥视频末帧')
    return Image.fromarray(cv2.cvtColor(frame,cv2.COLOR_BGR2RGB)).crop((0,295,505,694))

views=[(1,'front','正面 · 黄翼'),(3,'back','背面 · 红翼'),(4,'left','左侧'),(2,'right','右侧'),(0,'top','顶部'),(5,'bottom','底部')]
modules=[(11,'left','深色侧机芯 · 灰上黑下'),(12,'right','红侧机芯 · 黑上灰下'),(10,'inside','机芯内侧 · 白色通孔与横扣'),(9,'pin','灯冠底部 · 中心插销'),(13,'base','支脚与立板'),(85,'under','双横桥 · 白色和沙色压板')]
crops={10:(140,465,1040,1500),11:(180,630,805,1550),12:(175,510,899,1570),13:(130,640,1185,1400),9:(840,265,1109,510)}
for mode,items in [('comparison',views),('modules',modules)]:
    s=Image.new('RGB',(1560,1470),'#f4f6fa')
    draw=ImageDraw.Draw(s)
    for j,(idx,name,label) in enumerate(items):
        x=j%2*780
        y=j//2*490
        draw.text((x+22,y+15),label,fill='#172e42',font=font)
        if idx==85:
            a=frame85()
        else:
            a=ImageOps.exif_transpose(Image.open(raw[idx]))
            if mode=='comparison':
                bb=Image.open(p/f'masks/{idx}.png').getbbox()
                a=a.crop((bb[0]-35,bb[1]-35,bb[2]+35,bb[3]+35))
            else:
                size=1650 if idx==9 else 1800
                a.thumbnail((size,size))
                a=a.crop(crops[idx]).point(lambda v:255*(v/255)**.65)
        b=clean(p/('views' if mode=='comparison' else 'modules')/f'{name}.png')
        for n,img in enumerate([a,b]):
            place(s,img,x+14+n*380,y+57,366,408)
    s.save(p/f'{mode}.jpg',quality=94)
    s.thumbnail((1080,1010))
    s.save(p/f'{mode}-check.jpg',quality=92)
s=Image.new('RGB',(1560,550),'white')
draw=ImageDraw.Draw(s)
for i,(name,title) in enumerate([('preview','整机'),('folded','折翼演示'),('exploded','按模块分解')]):
    place(s,clean(p/f'views/{name}.png'),i*520,10,504,466)
    draw.text((i*520+260,505),title,fill='#172e42',font=font,anchor='mm')
s.save(p/'poses.jpg',quality=95)

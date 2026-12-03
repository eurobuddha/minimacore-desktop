"use strict";
// ImageEditor.CropStage: cover the frame, then pan the image only within its visible bounds.
const AtelierPlate = (() => {
  function settings() {
    return {aspect:1,rotation:0,zoom:1,x:0,y:0,flipX:false,flipY:false,look:"None",brightness:0,contrast:1,saturation:1};
  }
  function crop(width,height,s) {
    const quarter=s.rotation%180!==0, rw=quarter?height:width, rh=quarter?width:height;
    const aspect=s.aspect || rw/rh;
    const w=Math.min(rw,rh*aspect)/s.zoom, h=w/aspect;
    const travelX=Math.max(0,rw-w), travelY=Math.max(0,rh-h);
    return {rw,rh,w,h,travelX,travelY,left:travelX*(s.x+1)/2,top:travelY*(s.y+1)/2};
  }
  // The Android saturation ColorMatrix followed by contrast/brightness and, for Warm, its channel scale and bias.
  function tone(rgba,s) {
    const sat=s.look==="Noir"?0:s.saturation*(s.look==="Vivid"?1.35:1);
    const contrast=s.contrast*(s.look==="Vivid"?1.08:s.look==="Fade"?.9:1);
    const offset=(1-contrast)*128+s.brightness*255+(s.look==="Fade"?14:0);
    const warm=s.look==="Warm";
    if(sat===1 && contrast===1 && !offset && !warm)return;
    for(let i=0;i<rgba.length;i+=4) {
      const gray=.213*rgba[i]+.715*rgba[i+1]+.072*rgba[i+2];
      const red=(gray+(rgba[i]-gray)*sat)*contrast+offset;
      const green=(gray+(rgba[i+1]-gray)*sat)*contrast+offset;
      const blue=(gray+(rgba[i+2]-gray)*sat)*contrast+offset;
      rgba[i]=warm?red*1.06+6:red;
      rgba[i+1]=warm?green*1.01+2:green;
      rgba[i+2]=warm?blue*.94-6:blue;
    }
  }
  function paint(canvas,img,s,limit) {
    const width=img.naturalWidth,height=img.naturalHeight;
    const box=crop(width,height,s), scale=Math.min(1,limit/Math.max(box.w,box.h));
    canvas.width=Math.max(1,Math.round(box.w*scale));canvas.height=Math.max(1,Math.round(box.h*scale));
    const g=canvas.getContext("2d",{willReadFrequently:true});
    g.fillStyle="black";g.fillRect(0,0,canvas.width,canvas.height);
    g.scale(canvas.width/box.w,canvas.height/box.h);g.translate(-box.left,-box.top);
    g.translate(box.rw/2,box.rh/2);g.scale(s.flipX?-1:1,s.flipY?-1:1);g.rotate(s.rotation*Math.PI/180);
    g.drawImage(img,-width/2,-height/2);
    if(s.look!=="None" || s.brightness!==0 || s.contrast!==1 || s.saturation!==1) {
      const frame=g.getImageData(0,0,canvas.width,canvas.height);
      tone(frame.data,s);g.putImageData(frame,0,0);
    }
    return box;
  }
  return {settings,crop,tone,paint};
})();
if(typeof module!=="undefined" && module.exports)module.exports=AtelierPlate;

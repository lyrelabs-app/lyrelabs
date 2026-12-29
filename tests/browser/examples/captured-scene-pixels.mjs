// tests/browser/examples/captured-scene-pixels.mjs
// Sample only the viewer, independent of capture raster density and CDP JPEG
// scaling. Used by example regressions to check actual acquired pixels.
import { readFile } from 'node:fs/promises';

export async function canvasRegion(page, selector) {
    return page.evaluate(`(() => {
        const canvas = document.querySelector(${JSON.stringify(selector)});
        if (!canvas?.width || !canvas?.height || !canvas.clientWidth || !canvas.clientHeight) throw Error('Scene not ready');
        const {x,y,width,height} = canvas.getBoundingClientRect();
        return {x:x/innerWidth, y:y/innerHeight, width:width/innerWidth, height:height/innerHeight, viewportAspect:innerWidth/innerHeight};
    })()`);
}

export async function scenePixels(page, image, region, type = 'jpeg') {
    return page.evaluate(`(async () => {
        const bitmap = await createImageBitmap(await (await fetch('data:image/${type};base64,${image.toString('base64')}')).blob());
        const {x,y,width,height,viewportAspect} = ${JSON.stringify(region)};
        if (Math.abs((bitmap.width/bitmap.height)/viewportAspect-1)>0.025) {
            const size=bitmap.width+'×'+bitmap.height;bitmap.close();
            throw Error('Captured raster '+size+' does not match the page viewport aspect '+viewportAspect.toFixed(3)+'. Check the headed browser window size before evaluating geometry.');
        }
        const surface = new OffscreenCanvas(160,100);
        const context = surface.getContext('2d', {willReadFrequently:true});
        context.drawImage(bitmap,x*bitmap.width,y*bitmap.height,width*bitmap.width,height*bitmap.height,0,0,160,100);
        bitmap.close();
        return Array.from(context.getImageData(0,0,160,100).data);
    })()`);
}

export async function* distinctScenePixels(page, frames, region, from = 0, to = frames.count) {
    const paths = new Set(Array.from({ length: to - from }, (_, i) => frames.framePath(i + from)));
    for (const path of paths) yield scenePixels(page, await readFile(path), region);
}

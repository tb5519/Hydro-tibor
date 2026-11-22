const { it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSync } = require('esbuild');
const module_ = { exports: {} };
new Function('module', buildSync({ entryPoints: [path.join(__dirname, '../packages/ui-default/components/lesson/screen_scroll.ts')],
    write: false, format: 'cjs' }).outputFiles[0].text)(module_);
const { findScreenChange } = module_.exports;

const width = 413, height = 171;
function frame(color) {
    return Uint32Array.from({ length: width*height }, (_, i) => color(i%width, Math.floor(i/width)));
}
function apply(previous, current, change) {
    const out = previous.slice();
    function copy(area, source, dy) {
        for (let y=area.y; y<area.y+area.h; y++) {
            const x = area.x;
            out.set(source.subarray((y-dy)*width+x, (y-dy)*width+x+area.w), y*width+x);
        }
    }
    if (change.scroll) {
        const { x,y,w,h,dy } = change.scroll;
        copy({x,y:y+Math.max(dy,0),w,h:h-Math.abs(dy)},previous,dy);
    }
    copy(change,current,0);
    for (const region of change.extras || []) copy(region,current,0);
    return out;
}
it('encodes upwards and downwards scrolls with exact uncovered rows and an independently moving marker', () => {
    const previous = frame((x,y) => y < 14 ? x%3 : (x>25 && x<385 ? (x*757+y*1771) ^ (y%11) : 240));
    for (const dy of [-13,17]) {
        const current=frame((x,y) => {
            if (x>=74 && x<89 && y>101 && y<111) return 42;
            if (y<15 || y>154) return previous[y*width+x];
            return y-dy>=15 && y-dy<=154 ? previous[(y-dy)*width+x] : 247;
        });
        const change=findScreenChange(previous,current,width,height);
        assert.equal(change.scroll?.dy,dy);
        assert.equal(change.h,Math.abs(dy));
        assert(change.extras?.length);
        assert.deepEqual(apply(previous,current,change),current);
    }
});
it('preserves single-pixel updates and falls back for an unrelated new desktop', () => {
    const previous=frame((x,y)=>(x*711+y*951) ^ y);
    assert.equal(findScreenChange(previous,previous,width,height),undefined);
    const current=previous.slice();current[9*width+380]^=1;
    assert.deepEqual(findScreenChange(previous,current,width,height),{x:380,y:9,w:1,h:1});
    const other=frame((x,y)=>(x*843+y*551) ^ x);
    const change=findScreenChange(previous,other,width,height);
    assert.equal(change.scroll,undefined);
    assert.deepEqual(apply(previous,other,change),other);
});

it('catches up after a large scroll and bounds independent repairs without changing other pixels', () => {
    const previous = frame((x, y) => (x * 857 + y * 993) ^ (x * y));
    const dy = -104;
    const current = frame((x, y) => {
        if (y < height + dy && y % 3 === 0 && x === 16 + y) return 514;
        return y < height + dy ? previous[(y - dy) * width + x] : 16;
    });
    const change = findScreenChange(previous, current, width, height);
    assert.equal(change.scroll?.dy, dy);
    assert(change.extras.length > 0 && change.extras.length <= 16);
    assert.deepEqual(apply(previous, current, change), current);
});

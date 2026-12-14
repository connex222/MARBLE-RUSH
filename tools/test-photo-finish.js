// Run from the project root with node tools/test-photo-finish.js
'use strict';
const assert = require('node:assert/strict');
const MR = require('../src/engine.js');
const fs = require('node:fs');
const vm = require('node:vm');
let gp;
vm.runInNewContext(fs.readFileSync('src/modes/grandprix.js', 'utf8'), { registerMode(mode) { gp = mode; } });

function race(ids) {
  const w = new MR.World(MR.TRACKS.jungle(), {seed: 8421});
  for (const id of ids) w.addMarble(id, {name:id});
  w.go();
  return w;
}
function tick(w, time, fractions) {
  w.time = w.goTime + time;
  for (const [id, fraction] of Object.entries(fractions)) {
    const m = w.get(id);
    m.previousProgress = w.t.finishDist - 10 * fraction;
    m.prog = m.previousProgress + 10;
  }
  w.rankAndRules(.01);
}
for (const ids of [['Ann','Bob'], ['Bob','Ann']]) {
  const w = race(ids);
  tick(w, 44.89, {Ann:.8, Bob:.2});
  assert.equal(w.get('Bob').place, 1);
  assert.equal(w.get('Ann').place, 2);
  assert.equal(w.get('Bob').finishTime.toFixed(2), '44.88');
  assert.equal(w.get('Ann').finishTime.toFixed(2), '44.89');
}
for (const adjacent of [false, true]) {
  const w = race(['Bob','Ann','Cat']);
  tick(w, 44.88, adjacent ? {Bob:.9} : {Bob:.9, Ann:.9});
  tick(w, 44.89, adjacent ? {Ann:.1, Cat:.9} : {Cat:.9});
  const standings = w.standings();
  assert.deepEqual(standings.map(m => m.place), [1,1,3]);
  assert.deepEqual(standings.map(m => m.rank), [1,2,3]);
  const players = new Map(standings.map(m => [m.id, {id:m.id, points:0, wins:0, races:0, tot:{...m.stats}}]));
  gp.roundResults({standings, players, points:[10,8,6]});
  assert.deepEqual([...players.values()].map(p => [p.lastPlace,p.points,p.wins]), [[1,10,1],[1,10,1],[3,6,0]]);
  const awards = MR.giveAwards([...players.values()]);
  for (const id of ['Ann','Bob']) assert.equal(awards.get(id), 'Cup Champion');
}
console.log('PASS: crossing order, shared hundredths, points, ranks and joint champions.');

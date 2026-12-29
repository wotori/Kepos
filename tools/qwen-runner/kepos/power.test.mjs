import test from 'node:test'
import assert from 'node:assert/strict'
import {budget, measured} from './power.mjs'

test('profile caps apply to one turn and keep smaller user limits',()=>{
  assert.equal(budget().limit,undefined)
  assert.deepEqual(budget('eco',2048,8),{mode:'eco',threads:2,limit:64})
  assert.deepEqual(budget('balanced',13,8),{mode:'balanced',threads:4,limit:13})
  assert.deepEqual(budget('fast',undefined,4),{mode:'fast',threads:4,limit:256})
  assert.deepEqual(budget('plugged',1024,14),{mode:'plugged',threads:14,limit:1024})
  assert.throws(()=>budget('__proto__'))
})

test('meter streams separately, uses actual token counts and closes on failure',async()=>{
  let stops=0,live
  const start=async report=>{
    report({seconds:1,watts:10})
    return ()=>{stops++;return {seconds:2,samples:3,wh:0.01}}
  }
  const {energy}=await measured(budget('eco'),m=>live=m,async()=>7,start)
  assert.equal(live.mode,'eco')
  assert.equal(energy.tokens,7)
  assert.equal(energy.wh,0.01)
  await assert.rejects(measured(budget('fast'),()=>{},async()=>{throw Error('offline')},start))
  assert.equal(stops,2)
})

test('a live sample without a subscriber still produces final energy',async()=>{
  const {energy}=await measured(budget(),undefined,async()=>12,async report=>{
    await new Promise(resolve=>setImmediate(()=>{report({seconds:1});resolve()}))
    return ()=>({seconds:2,samples:1})
  })
  assert.deepEqual(energy,{mode:'standard',seconds:2,samples:1,tokens:12})
})

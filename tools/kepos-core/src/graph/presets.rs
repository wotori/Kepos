use super::{FORMAT, Graph, NPC, OWNER};
use serde_json::json;

pub fn personal() -> Graph {
    serde_json::from_value(json!({
        "format":FORMAT,"id":"personal","revision":1,"on":OWNER,"entry":"recall",
        "budget":{"steps":10,"modelCalls":3},
        "nodes":[
            {"id":"recall","kind":"memory.read","limit":4,"next":{"ok":"answer","empty":"answer","unavailable":"answer"}},
            {"id":"answer","kind":"chat.reply","prompt":"assistant.v1","next":{"delivered":"extract"}},
            {"id":"extract","kind":"memory.propose","source":"current_user_turn","next":{"candidate":"review","none":"end"}},
            {"id":"review","kind":"owner.approval","next":{"approved":"save","declined":"end","expired":"end"}},
            {"id":"save","kind":"memory.write","next":{"saved":"end","already_saved":"end","conflict":"end"}},
            {"id":"end","kind":"end"}
        ]
    })).expect("built-in assistant graph")
}

pub fn npc() -> Graph {
    serde_json::from_value(json!({
        "format":FORMAT,"id":"npc","revision":1,"on":NPC,"entry":"restore",
        "budget":{"steps":8,"modelCalls":1},
        "nodes":[
            {"id":"restore","kind":"npc.restore","next":{"ready":"observe"}},
            {"id":"observe","kind":"npc.observe","next":{"seen":"prepare"}},
            {"id":"prepare","kind":"npc.prepare","limit":12,"next":{"online":"choose","offline":"rules"}},
            {"id":"choose","kind":"npc.decide","next":{"chosen":"commit","unavailable":"rules"}},
            {"id":"rules","kind":"npc.rules","next":{"chosen":"commit"}},
            {"id":"commit","kind":"npc.commit","next":{"applied":"save"}},
            {"id":"save","kind":"npc.save","next":{"saved":"end"}},
            {"id":"end","kind":"end"}
        ]
    })).expect("built-in character graph")
}

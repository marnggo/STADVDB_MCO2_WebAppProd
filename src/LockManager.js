const lockTable = new Map();

export function getRecord(paymentID){
    if(!lockTable.has(paymentID))
        lockTable.set(paymentID, { holders: [], waitingQueue: [] });
    return lockTable.get(paymentID);
}

export function cleanup(paymentID, record){
    if(record.holders.length === 0 && record.waitingQueue.length === 0)
        lockTable.delete(paymentID);
}

export function releaseLock(paymentID, transID) {
    const record = lockTable.get(paymentID);
    if(!record) {
        return false;
    }

    const before = record.holders.length + record.waitingQueue.length;

    record.holders = record.holders.filter(h => h.transID !== transID);
    record.waitingQueue = record.waitingQueue.filter(w => w.transID !== transID);

    const removed = before !== record.holders.length + record.waitingQueue.length;
    
    processWaitingQueue(paymentID, record);
    cleanup(paymentID, record);

    return removed;
}

export function processWaitingQueue(paymentID, record) {
    while(record.waitingQueue.length > 0){
        const next = record.waitingQueue[0];

        if(!isCompatible(paymentID, next.lockType, next.transID))
            break;

        record.waitingQueue.shift();
        record.holders = record.holders.filter(h => h.transID !== next.transID);
        record.holders.push(next);
        console.log("GRANTED");
    }

}

export function grantLock(paymentID, lockType, transID) {
    const record = getRecord(paymentID);

    if(record.waitingQueue.some(w => w.transID === transID))
        return "WAITING";

    const held = record.holders.find(h => h.transID === transID);

    if(held){
        if(held.lockType === "EXCLUSIVE" || lockType === "SHARED")
            return "GRANTED";

        if(isCompatible(paymentID, "EXCLUSIVE", transID)){
            held.lockType = "EXCLUSIVE";
            return "GRANTED";
        }

        record.waitingQueue.push({ transID, lockType });
        return "WAITING"
    }

    if(record.waitingQueue.length === 0 && isCompatible(paymentID, lockType, transID)){
        record.holders.push({ transID, lockType });
        return "GRANTED";
    }

    record.waitingQueue.push({ transID, lockType });
    return "WAITING"; 
}

export function getLockStatus(paymentID, transID){
    const record = lockTable.get(paymentID);
    if(!record)
        return "NONE";

    if(record.waitingQueue.some(w => w.transID === transID))
        return "WAITING";

    if(record.holders.some(h => h.transID === transID))
        return "GRANTED";
    
    return "NONE";
}

export function getLockTableSnapshot(){
    return Object.fromEntries(
        [...lockTable].map(([paymentID, rec]) => [
            paymentID, {
                holders: rec.holders.map(h => ({ ...h })),
                waitingQueue: rec.waitingQueue.map(w => ({ ...w }))
            }
        ])
    )
}

export function isCompatible(paymentID, lockType, transID = null) {
    const holders = (lockTable.get(paymentID)?.holders ?? []).filter(h => h.transID !== transID);

    if(holders.length === 0) {
        return true;
    }
   
    if(lockType === "SHARED") {
        return holders.every(h => h.lockType === "SHARED");
    }

    //false if even one transaction holds an exclusive lock
    return false;
}



/*
TESTS: 

    lockTable.set(101, {
        holders: [
            { transID: 'T1', lockType: 'SHARED' },
        ],
        waitingQueue: [
            {transID: 'T2', lockType: 'EXCLUSIVE'}
        ]
    });

    console.log(isCompatible(101, "SHARED"));
    console.log(isCompatible(101, "EXCLUSIVE"));
    grantLock(101, "SHARED", "T3");
    console.log(lockTable);
    releaseLock(101, "T1");
    console.log(lockTable);
*/ 


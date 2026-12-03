const lockTable = new Map();

//sample record
//NOTE: paymentID is the same for all nodes of the same record

lockTable.set(101, {
    holders: [
        { transID: 'T1', lockType: 'SHARED' },
    ],
    waitingQueue: [
        {transID: 'T2', lockType: 'EXCLUSIVE'}
    ]
});

export function releaseLock(paymentID, transID) {
    const record = lockTable.get(paymentID);
    if(!record) {
        return false;
    }
    //remove transaction from holders array
    record.holders = record.holders.filter(
        h => h.transID !== transID
    );
    //grants lock to waiting queue if compatible (first come first serve)
    processWaitingQueue(paymentID, record);
    return true;
}

export function processWaitingQueue(paymentID, record) {
    //TODO: once a lock is released, check if lock in waiting queue can be granted/compatible
    //if so, push it to the holder array
    //first come first serve 

    if(record.waitingQueue.length === 0) {
        return;
    }
    const next = record.waitingQueue[0]; 

    if(isCompatible(paymentID, next.lockType)) {
       record.waitingQueue.shift(); //remove from queue
       record.holders.push(next); //push to holder array
       console.log("GRANTED");
    }

}

//TODO: autogenerate a trans ID
//should i make the trans id when grantLock is called?
export function grantLock(paymentID, lockType, transID) {
    if (!lockTable.has(paymentID)) {
        lockTable.set(paymentID, {
            holders: [],
            waitingQueue: []
        });
    }
    
    const record = lockTable.get(paymentID);

    //if there are no other trans in waiting queue and lock is available, push to holders array
    if (record.waitingQueue.length === 0 && isCompatible(paymentID, lockType)) {
        record.holders.push({
            transID,
            lockType
        });

        return "GRANTED";
    }
    //if not available, push to waiting queue
    record.waitingQueue.push({
        transID,
        lockType
    });

    return "WAITING";
}


export function isCompatible(paymentID, lockType) {
   const holders = lockTable.get(paymentID)?.holders ?? [];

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

    console.log(isCompatible(101, "SHARED"));
    console.log(isCompatible(101, "EXCLUSIVE"));
    grantLock(101, "SHARED", "T3");
    console.log(lockTable);
    releaseLock(101, "T1");
    console.log(lockTable);
*/ 


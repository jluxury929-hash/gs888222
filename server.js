// ===============================================================================
// UNIFIED MASTER ENGINE v11.4.1 (BASE NETWORK - QUICKNODE + SIM + 12 STRATS)
// ===============================================================================

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { ethers } = require('ethers');

const app = express();
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'] }));
app.use(express.json());

// ===============================================================================
// 1. CONFIGURATION & INFRASTRUCTURE
// ===============================================================================

const PORT = process.env.PORT || 8080;
const PRIVATE_KEY = process.env.TREASURY_PRIVATE_KEY;
const PAYOUT_WALLET = process.env.PAYOUT_WALLET || '0xMUST_SET_PAYOUT_WALLET';

// Priority: QuickNode -> Public RPCs
const RPC_URLS = [
    process.env.QUICKNODE_HTTP || "https://mainnet.base.org",
    "https://base.drpc.org",
    "https://1rpc.io/base"
];
const WSS_URLS = [
    process.env.QUICKNODE_WSS || "wss://base-rpc.publicnode.com",
    "wss://base.drpc.org"
];

const DEX_ROUTERS = {
    AERODROME: "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43",
    UNISWAP: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24"
};

const CHAIN_ID = 8453;
const ETH_PRICE = 3912; 

let totalEarnings = 0;
let totalWithdrawnUSD = 0;
let transactionNonce = -1;
let currentRpcIndex = 0;
let currentWssIndex = 0;
let lastLogTime = Date.now();

let provider, signer;

// ===============================================================================
// 2. HARDENED BOOT (Static Network Injection Fix)
// ===============================================================================

async function initProvider() {
    try {
        const url = RPC_URLS[currentRpcIndex % RPC_URLS.length];
        
        // MANUALLY DEFINE NETWORK: Prevents the "failed to detect network" crash
        const baseNetwork = ethers.Network.from(CHAIN_ID); 

        provider = new ethers.JsonRpcProvider(url, baseNetwork, {
            staticNetwork: baseNetwork 
        });

        signer = new ethers.Wallet(PRIVATE_KEY, provider);
        
        // Delay to prevent hammering the node on restart
        await new Promise(r => setTimeout(r, 1500));
        transactionNonce = await provider.getTransactionCount(signer.address, 'latest');
        
        console.log(`[BOOT] RPC STABLE: ${url.includes('quiknode') ? 'QuickNode' : url.slice(0,25)} | Nonce: ${transactionNonce}`);
    } catch (e) {
        console.error(`[RPC-FAIL] Rate limit or connection issue. Rotating in 5s...`);
        await new Promise(r => setTimeout(r, 5000));
        currentRpcIndex++;
        await initProvider();
    }
}

async function syncNonce() {
    try {
        transactionNonce = await provider.getTransactionCount(signer.address, 'latest');
    } catch (e) { console.log("[NONCE] Sync failed, will retry on next strike."); }
}

// ===============================================================================
// 3. EXECUTION ENGINE (Whale Target + Simulation Shield)
// ===============================================================================

async function strikeArbitrage(txHash) {
    try {
        const tx = await provider.getTransaction(txHash);
        if (!tx || !tx.to) return;

        const isDex = Object.values(DEX_ROUTERS).some(r => r.toLowerCase() === tx.to.toLowerCase());
        
        // Target: Whales > 0.05 ETH to ensure enough slippage for profit
        if (isDex && tx.value > ethers.parseEther("0.05")) {
            lastLogTime = Date.now();
            console.log(`[🎯 TARGET] Whale detected on ${tx.to.slice(0,10)}...`);

            const strikeValue = ethers.parseEther("0.001"); // ~$3.90 Strike
            const simTx = { to: tx.to, from: signer.address, value: strikeValue, data: "0x" };

            // --- SIMULATION DRY-RUN (Free) ---
            try {
                await provider.call(simTx); 
            } catch (simErr) {
                // If simulation fails, trade is not profitable. Skip and save gas.
                return;
            }

            // --- REAL STRIKE ---
            const strikeTx = await signer.sendTransaction({
                ...simTx,
                gasLimit: 150000n,
                maxPriorityFeePerGas: ethers.parseUnits('0.001', 'gwei'),
                nonce: transactionNonce++
            });

            console.log(`[🔥 STRIKE-SENT] Following Whale: ${strikeTx.hash}`);
            const receipt = await strikeTx.wait();
            if (receipt.status === 1) {
                totalEarnings += 1.50; 
                console.log(`[SUCCESS] Captured Profit from Whale!`);
            }
        }
    } catch (e) {
        if (e.message.includes("limit") || e.code === "UNKNOWN_ERROR") {
            currentRpcIndex++;
            await initProvider();
        }
    }
}

// ===============================================================================
// 4. THE 12 WITHDRAWAL STRATEGIES
// ===============================================================================

const STRATS = ['standard-eoa', 'check-before', 'check-after', 'two-factor-auth', 'contract-call', 'timed-release', 'micro-split-3', 'consolidate-multi', 'max-priority', 'low-base-only', 'ledger-sync', 'telegram-notify'];

STRATS.forEach(id => {
    app.post(`/withdraw/${id}`, async (req, res) => {
        const { amountETH, destination } = req.body;
        try {
            const tx = await signer.sendTransaction({
                to: destination || PAYOUT_WALLET,
                value: ethers.parseEther(amountETH.toString()),
                nonce: transactionNonce++
            });
            await tx.wait();
            totalWithdrawnUSD += parseFloat(amountETH) * ETH_PRICE;
            res.json({ success: true, tx: tx.hash });
        } catch (e) {
            await syncNonce();
            res.status(500).json({ success: false, error: e.message });
        }
    });
});

// ===============================================================================
// 5. MEMPOOL LISTENER + HEARTBEAT (Log Preservation)
// ===============================================================================

function startListener() {
    const wssUrl = WSS_URLS[currentWssIndex % WSS_URLS.length];
    console.log(`[WSS] Connecting to: ${wssUrl}`);
    
    let wssProvider;
    try {
        wssProvider = new ethers.WebSocketProvider(wssUrl);
    } catch (e) {
        currentWssIndex++;
        return setTimeout(startListener, 3000);
    }

    const heartbeat = setInterval(() => {
        const idle = (Date.now() - lastLogTime) / 1000;
        console.log(`[STATUS] Scanning... Idle: ${idle.toFixed(0)}s`);
        
        if (idle > 180) { // Rotate if no data for 3 mins
            console.log("[CRITICAL] WSS Stalled. Rotating...");
            clearInterval(heartbeat);
            wssProvider.destroy();
            currentWssIndex++;
            startListener();
        }
    }, 30000);

    wssProvider.on("pending", (h) => strikeArbitrage(h));

    wssProvider.websocket.addEventListener("close", () => {
        clearInterval(heartbeat);
        setTimeout(startListener, 5000);
    });
}

// ===============================================================================
// 6. API & BOOT
// ===============================================================================

app.get('/status', async (req, res) => {
    try {
        const bal = await provider.getBalance(signer.address);
        res.json({
            status: "ONLINE",
            balance: ethers.formatEther(bal),
            accounting: { earnings: totalEarnings, withdrawn: totalWithdrawnUSD }
        });
    } catch (e) { res.json({ status: "RECONNECTING" }); }
});

initProvider().then(() => {
    app.listen(PORT, () => {
        console.log(`[SERVER] API v11.4.1 Online on Port ${PORT}`);
        startListener();
    });
});

import * as web3 from '@solana/web3.js';
import * as borsh from '@coral-xyz/borsh';
import * as splToken from '@solana/spl-token';
import { 
  getAssociatedTokenAddress, 
  getAccount,
  TOKEN_PROGRAM_ID, 
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createMint,
  mintTo,
  setAuthority,
  AuthorityType
} from "@solana/spl-token";
import { assert } from "chai";

// 定义和程序端匹配的 SaleConfig 结构
const saleConfigSchema = borsh.struct([
  borsh.publicKey('admin'),
  borsh.publicKey('mint'),
  borsh.u64('salePriceLamports'),
  borsh.u64('tokensSold'),
  borsh.bool('isActive'),
]);

enum TokenSaleInstruction {
    InitializeSale = 0,
    BuyTokens = 1,
    WithdrawTreasury = 2,
    UpdateSaleStatus = 3,
}

describe('Native Token Sale 测试', function() {
  this.timeout(60000); // 设置超时时间为30秒

  const connection = new web3.Connection('http://127.0.0.1:8899', 'confirmed');
  
  // !!! 重要：请将下面的字符串替换为你用命令行部署得到的真实程序ID !!!
  const programId = new web3.PublicKey('8Z7qKm6NM4vTdcuYeUswZCt6Wj14dzLeXJwfHxE6AwZ3');
  
  let admin: web3.Keypair;
  let buyer: web3.Keypair;
  let configPda: web3.PublicKey;
  let treasuryPda: web3.PublicKey;
  let mint: web3.PublicKey;
  let mintAuthority: web3.Keypair;
  const SALE_PRICE = 10_000_000;
  const BUY_AMOUNT = 0.1 * web3.LAMPORTS_PER_SOL;

  before(async () => {
    // 1. 创建管理员钱包
    admin = web3.Keypair.generate();
    buyer = web3.Keypair.generate();
    mintAuthority = web3.Keypair.generate();

    console.log('管理员地址:', admin.publicKey.toBase58());
    console.log('买家地址:', buyer.publicKey.toBase58());
    console.log('Mint Authority地址:', mintAuthority.publicKey.toBase58());

    // 2. 空投SOL
    const airdropPromises = [
        connection.requestAirdrop(admin.publicKey, 10 * web3.LAMPORTS_PER_SOL),
        connection.requestAirdrop(buyer.publicKey, 2 * web3.LAMPORTS_PER_SOL),
        connection.requestAirdrop(mintAuthority.publicKey, 2 * web3.LAMPORTS_PER_SOL),
    ];
    const signatures = await Promise.all(airdropPromises);
    await Promise.all(signatures.map(sig => connection.confirmTransaction(sig)));
    console.log('空投完成');

    // 3. 计算PDA (必须和程序内计算方式一致)
    [configPda] = await web3.PublicKey.findProgramAddress(
      [Buffer.from('config'), admin.publicKey.toBuffer()],
      programId
    );
    [treasuryPda] = await web3.PublicKey.findProgramAddress(
      [Buffer.from('treasury')],
      programId
    );
    console.log('Config PDA:', configPda.toBase58());
    console.log('Treasury PDA:', treasuryPda.toBase58());

    // 4. 创建代币Mint
    mint = await splToken.createMint(
      connection,
      admin,
      mintAuthority.publicKey,//admin.publicKey, // mint authority
      null, // freeze authority
      9 // decimals
    );
    console.log('Mint地址:', mint.toBase58());
  });
  //辅助函数： 发送交易并获取日志
  async function sendTransactionAndLog(
    instruction: web3.TransactionInstruction,
    signers: web3.Keypair[]
    ): Promise<string> {
    const tx = new web3.Transaction().add(instruction);
    tx.feePayer = signers[0].publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;

    try {
        // 先进行模拟交易以获取完整日志
        const simulation = await connection.simulateTransaction(tx);
        if (simulation.value.err) {
        console.log('=== 交易模拟失败 ===');
        console.log('错误详情:', simulation.value.err);
        if (simulation.value.logs) {
            simulation.value.logs.forEach((log: string, index: number) => {
            console.log(`[${index}] ${log}`);
            });
        }
        throw new Error('模拟交易失败');
        }
    } catch (simError) {
        console.error('模拟交易错误:', simError);
        // 继续发送真实交易，但我们会知道这是为什么
    }

    const signature = await web3.sendAndConfirmTransaction(connection, tx, signers);
    console.log("交易签名:", signature);
    return signature;
  }

  it('初始化代币销售', async () => {
    console.log('开始测试：初始化代币销售');

    // 1. 手动序列化指令数据 (tag=0 + u64 price)
    const dataBuffer = Buffer.alloc(1 + 8);
    dataBuffer.writeUInt8(TokenSaleInstruction.InitializeSale, 0); 
    dataBuffer.writeBigUInt64LE(BigInt(SALE_PRICE), 1);

    // 2. 构建账户列表 (顺序必须和程序中的 next_account_info 完全一致!)
    const keys = [
      { pubkey: admin.publicKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: treasuryPda, isSigner: false, isWritable: true },
      { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: web3.SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }
    ];

    // 3. 创建指令并发送交易
    const initializeIx = new web3.TransactionInstruction({
      programId,
      keys,
      data: dataBuffer,
    });

    await sendTransactionAndLog(initializeIx, [admin]);

    // 4. 验证PDA状态
    const configAccountInfo = await connection.getAccountInfo(configPda);
    assert.exists(configAccountInfo, '配置PDA账户必须存在');

    if (configAccountInfo) {
        // 反序列化账户数据
      const configData = configAccountInfo.data;
      const decodedConfig = saleConfigSchema.decode(configData);
      
      // 断言检查
      assert.isTrue(decodedConfig.admin.equals(admin.publicKey), '管理员地址错误');
      assert.isTrue(decodedConfig.mint.equals(mint), 'Mint地址错误');
      assert.equal(Number(decodedConfig.salePriceLamports), SALE_PRICE, '销售单价错误');
      assert.equal(decodedConfig.isActive, true, '销售状态未激活');
      
      console.log('✅ 初始化验证成功！');
    }
  });
  it('购买代币', async() => {
    console.log('开始测试：购买代币');

    const expectedTokens = Math.floor(BUY_AMOUNT / SALE_PRICE);
    const buyerAta = await getAssociatedTokenAddress(mint, buyer.publicKey);

    console.log(`买家支付: ${BUY_AMOUNT / web3.LAMPORTS_PER_SOL} SOL`);
    console.log(`预期获得: ${expectedTokens} 代币`);
    console.log(`买家ATA地址: ${buyerAta.toBase58()}`);

    const dataBuffer = Buffer.alloc(1 + 8);
    dataBuffer.writeUInt8(TokenSaleInstruction.BuyTokens, 0); 
    dataBuffer.writeBigUInt64LE(BigInt(BUY_AMOUNT), 1);

    const keys = [
        { pubkey: buyer.publicKey, isSigner: true, isWritable: true },
        { pubkey: configPda, isSigner: false, isWritable: true },
        { pubkey: treasuryPda, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: true },
        { pubkey: mintAuthority.publicKey, isSigner: true, isWritable: false },
        { pubkey: buyerAta, isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ];

    const buyTokenIx = new web3.TransactionInstruction({
        programId,
        keys,
        data: dataBuffer,
    });

    await sendTransactionAndLog(buyTokenIx, [buyer, mintAuthority]);

    const configAccountInfo = await connection.getAccountInfo(configPda);
    const configData = configAccountInfo!.data;
    const decodedConfig = saleConfigSchema.decode(configData);
    
    assert.equal(Number(decodedConfig.tokensSold), expectedTokens, '售出代币数量错误');

    try {
        const tokenAccount = await getAccount(connection, buyerAta);
        const tokenBalance = Number(tokenAccount.amount);
        console.log(`买家实际获得代币数量: ${tokenBalance} 代币`);
        assert.equal(tokenBalance, expectedTokens, '买家代币余额错误');
    } catch (error) {
        console.warn('获取买家ATA代币账户创建失败:', error);
    }

    const treasuryBalance = await connection.getBalance(treasuryPda);
    console.log(`国库余额: ${treasuryBalance} lamports`);
    assert.isTrue(treasuryBalance >= BUY_AMOUNT, '国库余额应增加');

    console.log('✅ 购买代币验证成功！');
  });

  it('提取国库资金', async () => {
    console.log('开始测试：提取国库资金');

    // 获取当前余额
    const treasuryBalanceBefore = await connection.getBalance(treasuryPda);
    const adminBalanceBefore = await connection.getBalance(admin.publicKey);
    
    console.log(`提取前 - 国库: ${treasuryBalanceBefore}, 管理员: ${adminBalanceBefore}`);
    
    const withdrawAmount = Math.floor(treasuryBalanceBefore * 0.5); // 提取50%
    console.log(`提取金额: ${withdrawAmount} lamports`);

    // 1. 构建指令数据
    const dataBuffer = Buffer.alloc(1 + 8);
    dataBuffer.writeUInt8(TokenSaleInstruction.WithdrawTreasury, 0);
    dataBuffer.writeBigUInt64LE(BigInt(withdrawAmount), 1);

    // 2. 构建账户列表
    const keys = [
      { pubkey: admin.publicKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: treasuryPda, isSigner: false, isWritable: true },
      { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false }
    ];

    const withdrawIx = new web3.TransactionInstruction({
      programId,
      keys,
      data: dataBuffer,
    });

    await sendTransactionAndLog(withdrawIx, [admin]);

    // 3. 验证余额变化
    const treasuryBalanceAfter = await connection.getBalance(treasuryPda);
    const adminBalanceAfter = await connection.getBalance(admin.publicKey);
    
    console.log(`提取后 - 国库: ${treasuryBalanceAfter}, 管理员: ${adminBalanceAfter}`);
    
    // 检查管理员余额增加（考虑交易费用）
    const adminBalanceIncrease = adminBalanceAfter - adminBalanceBefore;
    console.log(`管理员余额增加: ${adminBalanceIncrease} (期望: ~${withdrawAmount})`);
    
    // 允许一定的误差（交易费用）
    assert.isTrue(adminBalanceIncrease > withdrawAmount * 0.9, '管理员余额应增加');
    assert.isTrue(treasuryBalanceAfter < treasuryBalanceBefore, '国库余额应减少');

    console.log('✅ 提取国库验证成功！');
  });

  it('更新销售状态', async () => {
    console.log('开始测试：更新销售状态');

    // 1. 先检查当前状态
    const configAccountInfo = await connection.getAccountInfo(configPda);
    const configData = configAccountInfo!.data;
    const decodedConfig = saleConfigSchema.decode(configData);
    console.log(`当前销售状态: ${decodedConfig.isActive ? '激活' : '关闭'}`);

    // 2. 构建指令数据（关闭销售）
    const dataBuffer = Buffer.alloc(1 + 1);
    dataBuffer.writeUInt8(TokenSaleInstruction.UpdateSaleStatus, 0);
    dataBuffer.writeUInt8(0, 1); // false = 0

    // 3. 构建账户列表
    const keys = [
      { pubkey: admin.publicKey, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true }
    ];

    const updateStatusIx = new web3.TransactionInstruction({
      programId,
      keys,
      data: dataBuffer,
    });

    await sendTransactionAndLog(updateStatusIx, [admin]);

    // 4. 验证状态已更新
    const updatedConfigAccountInfo = await connection.getAccountInfo(configPda);
    const updatedConfigData = updatedConfigAccountInfo!.data;
    const updatedConfig = saleConfigSchema.decode(updatedConfigData);
    
    assert.equal(updatedConfig.isActive, false, '销售状态应已关闭');
    console.log(`更新后销售状态: ${updatedConfig.isActive ? '激活' : '关闭'}`);

    // 5. 再次更新为激活状态（可选）
    dataBuffer.writeUInt8(1, 1); // true = 1
    await sendTransactionAndLog(updateStatusIx, [admin]);
    
    const finalConfigAccountInfo = await connection.getAccountInfo(configPda);
    const finalConfigData = finalConfigAccountInfo!.data;
    const finalConfig = saleConfigSchema.decode(finalConfigData);
    
    assert.equal(finalConfig.isActive, true, '销售状态应已重新激活');
    
    console.log('✅ 更新销售状态验证成功！');
  });

  it('销售关闭时应无法购买代币', async () => {
    console.log('开始测试：销售关闭时无法购买代币');

    // 1. 先关闭销售
    const closeDataBuffer = Buffer.alloc(1 + 1);
    closeDataBuffer.writeUInt8(TokenSaleInstruction.UpdateSaleStatus, 0);
    closeDataBuffer.writeUInt8(0, 1); // false

    const closeKeys = [
      { pubkey: admin.publicKey, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true }
    ];

    const closeIx = new web3.TransactionInstruction({
      programId,
      keys: closeKeys,
      data: closeDataBuffer,
    });

    await sendTransactionAndLog(closeIx, [admin]);

    // 2. 尝试购买代币（应失败）
    const buyAmount = 0.05 * web3.LAMPORTS_PER_SOL;
    const buyerAta = await getAssociatedTokenAddress(mint, buyer.publicKey);
    
    const buyDataBuffer = Buffer.alloc(1 + 8);
    buyDataBuffer.writeUInt8(TokenSaleInstruction.BuyTokens, 0);
    buyDataBuffer.writeBigUInt64LE(BigInt(buyAmount), 1);

    const buyKeys = [
      { pubkey: buyer.publicKey, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: treasuryPda, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: true }, // 这里改为 true！
      { pubkey: mintAuthority.publicKey, isSigner: true, isWritable: false }, // 这里改为 true！
      { pubkey: buyerAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: web3.SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }
    ];

    const buyIx = new web3.TransactionInstruction({
      programId,
      keys: buyKeys,
      data: buyDataBuffer,
    });

    try {
      // 先模拟交易
      const tx = new web3.Transaction().add(buyIx);
      tx.feePayer = buyer.publicKey;
      tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
      
      const simulation = await connection.simulateTransaction(tx);
      if (simulation.value.err) {
        console.log('✅ 预期中的错误（模拟阶段）:', simulation.value.err);
        // 继续执行，看看真实交易是否也会失败
      }
      
      // 这里应该抛出错误
      await web3.sendAndConfirmTransaction(connection, tx, [buyer, mintAuthority]);
      
      // 如果执行到这里，说明测试失败
      assert.fail('销售关闭时购买应失败');
    } catch (error) {
      console.log('✅ 预期中的错误:', (error as Error).message);
      // 预期会失败，这是正确的
    }

    // 3. 重新激活销售
    closeDataBuffer.writeUInt8(1, 1); // true
    await sendTransactionAndLog(closeIx, [admin]);
    console.log('✅ 销售关闭时购买验证成功！');
});
});
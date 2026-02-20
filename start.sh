#!/bin/bash

echo "═══════════════════════════════════════════════════"
echo "  🚀 QR File System - Startup Script"
echo "═══════════════════════════════════════════════════"
echo ""

# Check if Node.js is installed
if ! command -v node &> /dev/null
then
    echo "❌ Node.js is not installed. Please install Node.js first."
    echo "   Visit: https://nodejs.org/"
    exit 1
fi

echo "✅ Node.js version: $(node --version)"
echo ""

# Navigate to backend directory
cd backend

# Check if node_modules exists
if [ ! -d "node_modules" ]; then
    echo "📦 Installing dependencies..."
    npm install
    echo ""
fi

echo "═══════════════════════════════════════════════════"
echo "  ✨ Starting Server..."
echo "═══════════════════════════════════════════════════"
echo ""

# Start the server
node server.js